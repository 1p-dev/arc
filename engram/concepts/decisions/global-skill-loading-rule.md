# Global Skill Loading Rule

## Managed-root authority

Managed skills resolve at call time through `resolveEasyManagedSkillsDir()` in `runtime/src/canon/paths.ts`: `<configHome>/skills`, not the state directory. Bare-metal roots can coincide and hide the container defect. Missing roots must not be cached as permanently empty; `skills_refresh` bumps the shared invalidation epoch, and watchers must exercise real supported directory targets rather than deprecated chokidar glob strings. Bundled content resolves from the package's `assets/` tree; fixtures name their own bundled root instead of relying on a formerly broken resolver. The separate search-indexer process is pinned to the same config-home preference through `SEARCH_INDEXER_OPENCLAW_CONFIG_HOME` and source-parity tests. an internal note.

## Agent loading contract

Agents must load skills through the platform skill tools before reading skill files from disk.

Decision:

- `skills_load` is the first-choice mechanism when a skill name is known.
- `skills_search` is the first-choice mechanism when the capability is known
  but the skill name is not.
- Agents must not inspect guessed filesystem paths such as a global skills
  directory unless they are explicitly editing that skill's source, or a skill tool has returned a concrete path needed for a source edit.

Reason:

Some skills are child `skill-data` entries. They are intentionally hidden from the normal visible skills folder to avoid prompt bloat. A missing guessed path does not mean the skill, contract, or runtime surface is missing.

Implementation:

- `plugin/skills/nano-skill-loading/SKILL.md` contains the global rule.
- `runtime/src/agents/prompt-config/config.ts` includes `nano-skill-loading` in
  `NANO_BASELINE`.
- Effective force-loaded skills now merge `NANO_BASELINE` into any non-sandbox
  per-agent `prompt-config.json` override, so older pinned force-loaded lists cannot omit new baseline nano skills.

This was added after a Flowdown compiler run wrote a bad `compilation-notes.md` entry saying `flowdown-compiler-system` was missing because it looked for `/home/{operator}/.openclaw/skills/...`. The correct behaviour is to use `skills_load` by name and understand that `flowdown-compiler-system` lives in skill-data.
