---
name: config-skills
description: "Writing to `skills.*` -- bundled-skill allowlist, additional skill discovery dirs, watcher/debounce, install preferences, load limits, and per-skill `entries.*` config (enable + apiKey + env + config payload). Read before enabling/disabling a skill, before changing skill discovery paths, before tuning the model-facing skills prompt size."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F4DA"
disable-model-invocation: true
---

# `skills.*` -- skill discovery, loading, and per-skill config

Type: [openclaw/src/config/types.skills.ts](../../../openclaw/src/config/types.skills.ts).

## Shape

```jsonc
{
  "skills": {
    "allowBundled": ["nano-loop", "work-router"],     // optional: restricts bundled skills
    "load": {
      "extraDirs": ["/abs/path/to/extra/skills"],     // additional skill folders
      "watch": true,                                  // hot-reload on file changes
      "watchDebounceMs": 500
    },
    "install": {
      "preferBrew": false,
      "nodeManager": "pnpm"                           // "npm" | "pnpm" | "yarn" | "bun"
    },
    "limits": {
      "maxCandidatesPerRoot": 500,
      "maxSkillsLoadedPerSource": 200,
      "maxSkillsInPrompt": 50,                        // affects token cost per session
      "maxSkillsPromptChars": 8000,
      "maxSkillFileBytes": 65536
    },
    "entries": {
      "<skill-name>": {
        "enabled": true,
        "apiKey": { "source": "env", "provider": "default", "id": "..." },
        "env": { "FOO": "bar" },
        "config": { /* skill-defined */ }
      }
    }
  }
}
```

## What controls what

- **`skills.allowBundled[]`** -- if set, only listed bundled skills are eligible. Workspace-local and `extraDirs` skills are not affected. Use this to ship a minimal bundled set.
- **`skills.load.extraDirs[]`** -- additional skill folders scanned (lowest precedence). Each dir contains skill subfolders with `SKILL.md`.
- **`skills.load.watch`** -- enable hot reload on skill file changes (default off in immutable production images, on in dev).
- **`skills.limits.maxSkillsInPrompt`** -- caps the number of skills listed in the model-facing prompt. Lower this to reduce per-session token cost when many deferred skills exist.
- **`skills.limits.maxSkillsPromptChars`** -- approximate character cap on the skills prompt block.
- **`skills.entries.<name>`** -- per-skill enable + secrets + free-form config payload. The wrapper validates `enabled`, `apiKey`, `env`, `config`; the skill validates its own `config`.

## What to avoid

- **`skills.entries.<name>.config` with unknown keys.** The wrapper passes through, but the skill itself may reject. Read the skill's docs first.
- **`skills.allowBundled: ["..."]` accidentally narrow.** Removing a bundled skill that another skill depends on causes silent runtime failures (the dependent skill loads but its references fail). Be intentional.
- **`watch: true` in production with frequent file churn.** Causes constant reload pressure. Pair with a reasonable `watchDebounceMs` (500-2000).

## Per-skill API keys -- SecretRef

```bash
openclaw config set skills.entries.firecrawl.apiKey \
  --ref-provider default --ref-source env --ref-id FIRECRAWL_API_KEY \
  --dry-run
```

## Restart impact

`watch: true` toggles take effect on next gateway start. Adding a skill via `extraDirs` -- if watch is on, it's hot. Otherwise restart.

## Failure modes

- **`extraDirs` containing a non-existent path.** Skipped silently at scan time (not a load failure). Verify the path exists.
- **`maxSkillFileBytes` too low.** Large skills get skipped at scan. The platform's own `SKILL.md` files can be 5-10KB.
- **Disabling a force-loaded skill.** Some agents preload specific skills via `preloadSkills`. Disabling via `skills.entries.<name>.enabled: false` makes those agents fail to start a session. Coordinate with `agents.list[].preloadSkills`.

## Related

- `skill-router` skill -- for actually adding/refactoring skills (separate from config).
- `universal-skills-manager` skill -- for install/sync mechanics.
