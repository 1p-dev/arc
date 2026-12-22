---
created: 2026-05-05
updated: 2026-08-21
---
# Skill Notes Channel

Future-facing, reusable guidance about a skill belongs in its body when the loaded `Saving changes:` route permits a direct update, otherwise in `NOTES.md`. The recall cue is the next `skills_load` of that skill, so the storage location must match that path.

When the operator says "skill management" in this repo, default to `plugin/skills/` and `plugin/skills-agent/`, not the Codex or Claude harness skill directories. The project being built happens to share the SKILL.md format with the harness, but they are separate ecosystems.

## Rule

- Skill-management work in this repo means Player One runtime skills unless the operator explicitly points at the local harness.
- Skill content is guidance for future use: a reusable correction, missing step, constraint, edge case, workaround or better method that could belong in the skill body. Distil an incident into that rule.
- Correction or extension to a loaded skill: follow the `Saving changes:` line directly under `Source:`. `skills_load` derives it from the resolved project, agent-workspace, instance-custom, global, role or child source, canonical bundled-skill membership, sandbox state and the current agent's writer allowlist.
- When that line permits a direct update, review every attached notes section before editing. Fold relevant guidance into the body, remove only notes made duplicate or outdated by the edit, preserve unrelated notes and do not duplicate the change in a note or Memory Space.
- When that line says notes-only, or the route is unknown because the skill is not loaded, use `save_memory({ skill: "<name>", lesson: "..." })` rather than guessing or searching merely for write eligibility.
- Usage history, including who used a skill, what they did or produced, dates and status, stays in the task or session record. Independently durable user or project facts go to the relevant Memory Space.
- Project-wide fact, operator preference, or memory with no skill home: choose a writable Memory Space with `save_memory({})` or `save_memory({ target_slug: "<slug>" })`, then write through its guarded inbox or library target. A bare `{ lesson }` call is refused.
- `NOTES.md` may accumulate separate pieces of future-use guidance, but it must not replace current guidance in an editable skill body.

## Implementation Notes

Skill notes have three possible homes:

1. Project bundle: the project-owned skill's own `NOTES.md` (`scope: "project"`, mandatory for a project-owned skill)
2. Agent workspace: `<workspace>/skills/<name>/NOTES.md` (`scope: "agent"`, private)
3. Shared: `~/.openclaw/custom-skills/<name>/NOTES.md` (`scope: "shared"`, default for every non-project skill)

`save_memory` resolves the skill as a typo and ownership guard. A project-owned skill writes only inside its project bundle; it never falls through to shared or agent notes. A non-project skill defaults to the shared home and may use agent scope for a private lesson. Lower-scope note folders are created on demand and never copy the skill body. `skills_load` surfaces the applicable notes with the resolved skill. Sandboxed agents cannot write skill notes.

A one-time boot sweep in skills-sync (`migrateLegacySkillNotesToShared`, marker at `<stateDir>/migrations/skill-notes-shared-migration.done`) moved NOTES.md files from deploy-managed skill directories into the shared home, merging dated entries with deduplication. **It was deleted on 2026-08-29** once the fleet floor (v0.3.171) had passed the release that introduced it (v0.3.54); the marker file survives on tenants as an orphan. Nothing reintroduces legacy notes, because backup imports of legacy `systemNote` entities restore into the shared home, never the deploy-managed dirs.

Tool usage teaching belongs in tool descriptions and schema field descriptions when it is about the tool call shape. Do not update every casual skill mention of a tool just because the tool gained a new parameter.

## History

- 2026-05-05: `save_memory({ skill })`, sibling `NOTES.md`, and `skills_load` note rendering landed.
- 2026-05-11: Multi-skill `skills_load` reinforced the principle that tool descriptions own call-shape teaching.
- 2026-07-02: Two-home model landed — notes keyed by skill name in agent-workspace + shared custom-skills homes, `scope` param on `save_memory`, dual-source rendering in `skills_load`, boot migration out of deploy-managed dirs.
- 2026-07-14: Project-owned skills gained an exclusive project-bundle notes home; project scope now follows skill ownership rather than acting as a chat-level override.
- 2026-08-01: `skills_load` gained a resolver-aware `Saving changes:` line. Permitted updates became direct edits with attached-note reconciliation; notes-only and unknown routes use `save_memory({ skill, lesson })`.
- 2026-08-01: Skill-note eligibility was narrowed to future-use skill guidance. Run history and task-specific facts remain in their own records or Memory Spaces.

## Persisted size boundary

Each managed `NOTES.md` is capped at 4,096 UTF-8 bytes including its final newline. Writes check under the existing lock after deduplication; oversize proposals leave the file unchanged, while a legacy oversized file may only shrink or clear. Project bundle administration enforces the same boundary.

`skills_load` renders at most a UTF-8-safe 4,096-byte prefix per physical source and reports omitted bytes; preview exposes size metadata only. Truncated excerpts cannot drive bulk replacement. Notes hold concise reusable future-use rules, not task history, outputs, IDs or status, and full files are consolidated in place. See an internal note.

## Rename ownership

A bundled skill rename is incomplete until accumulated notes move to a live successor. Retired-skill pruning deliberately leaves user-authored `custom-skills/<old>/NOTES.md`, so changing only the directory and frontmatter strands guidance under a name nothing loads. Migration is semantic: each note moves to the successor that owns its subject, which may differ from the router inheriting the old name; unrelated notes remain intact. See an internal note.
