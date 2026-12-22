---
created: 2026-03-15
updated: 2026-03-26
---

# Skill Data Pattern and Discovery

Player One's `loadSkillsFromDir` (from `@mariozechner/pi-coding-agent`) recursively scans directories containing SKILL.md files: `~/.openclaw/skills/`, extension `skills/` dirs, workspace `skills/`, and bundled dirs. `resolveNestedSkillsRoot` detects `skills/` subdirectories inside extensions and uses them as baseDir.

## Problem

Child skills (e.g. 41 gws-* files under `plugin/skills/google-workspace/`) were appearing in every agent's prompt (~850 tokens) because the recursive scanner found them.

## Solution: skill-data directory

`plugin/skill-data/` holds SKILL.md files that should NOT be auto-discovered. `skills-sync.ts` copies these to `~/.1p/skill-data/` at runtime.

## Key rules

- Child skills (those with a `parent` field) are excluded from config entries and the `~/.1p/skills/` directory
- `ensureSkillsEnabled` filters children out of both core and deferred lists (`&& !s.parent`)
- Player One caches skill lists in each row's `skillsSnapshot` field in the shared `<state>/sessions.db`. Snapshots only refresh when `snapshotVersion` bumps via the file watcher. After removing skills, clear `skillsSnapshot` from all session rows and restart
- `scp -r` is additive -- deploy scripts must `rm -rf` target dirs before copying to remove deleted files
- See `.local/local-dev.md` "Skill management" section for clearing commands

## Agency System Reference Skill (2026-03-26)

Largest use of the skill-data pattern to date. Core router skill `agency-system` in `plugin/skills/` with 10 child skills in `plugin/skill-data/agency-*/`. Parent costs ~50 tokens; children cost zero until read. Total: 1,504 lines across 11 files. See [agency-system-skill.md](../projects/agency-system-skill.md).

## Addendum 2026-07-26: package scope rename (pending merge)

On the `pi-parity` branch the pi packages moved scope: `@mariozechner/pi-coding-agent` is now
`@earendil-works/pi-coding-agent` (0.82.0). `loadSkillsFromDir` survives; note the `Skill`
shape changed (`source: string` -> `sourceInfo: SourceInfo`, plus required
filePath/baseDir/disableModelInvocation). See an internal plan.
