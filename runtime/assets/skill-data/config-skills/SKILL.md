---
name: config-skills
description: "Writing to `skills.*` -- bundled-skill allowlist, discovery dirs, watcher/debounce, install preferences, load limits, and per-skill `entries.*` config. Covers trusted native vault references, broker bindings and legacy credential projection recovery."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F4DA"
disable-model-invocation: true
---

# `skills.*` -- skill discovery, loading, and per-skill config

## Shape

```jsonc
{
  "skills": {
    "allowBundled": ["nano-loop", "nano-common-router"], // optional: restricts bundled skills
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
        "apiKey": { "source": "vault", "provider": "player-one", "id": "vault-item-id" }, // trusted in-process integration only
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
- **`skills.entries.<name>`** -- per-skill enable, trusted integration reference and free-form config payload. The wrapper still recognises legacy `apiKey` and `env`; the hard boundary permits secret resolution only inside reviewed in-process integration code.

## What to avoid

- **`skills.entries.<name>.config` with unknown keys.** The wrapper passes through, but the skill itself may reject. Read the skill's docs first.
- **`skills.allowBundled: ["..."]` accidentally narrow.** Removing a bundled skill that another skill depends on causes silent runtime failures (the dependent skill loads but its references fail). Be intentional.
- **`watch: true` in production with frequent file churn.** Causes constant reload pressure. Pair with a reasonable `watchDebounceMs` (500-2000).
- **Gateway switches in `skills.entries.<name>.env`.** A skill's env is set in the gateway's own process for the run, so the gateway refuses the names that move its own traffic, credentials or files: the TLS and proxy variables, `AWS_BEDROCK_SKIP_AUTH`, every AWS endpoint override but `AWS_ENDPOINT_URL_S3`, the AWS config, credentials, container, instance-metadata and web-identity sources, the Player One state, config and code locations, the paths of programs the gateway runs, and the variables that steer the programs it spawns (`PYTHON*`, `GIT_*`, `UV_*`, `PIP_*`, `NPM_CONFIG_*`, `HOMEBREW_*`, `EDITOR`, `PAGER` and the like). The log names them: `Blocked skill env overrides for <skill>`. An S3-compatible skill sets `AWS_ENDPOINT_URL_S3`.

## Per-skill credentials

Store long-lived material in the encrypted Player One vault. A reviewed in-process integration may keep a native reference in `apiKey` and resolve it within the trusted runtime. For an agent-controlled CLI, SDK or MCP server, load `vault-use` and launch it through `player-one-vault` with literal `vault:{item-id}` references; never persist the value through `skills.entries.<name>.env`.

```
site_admin({ action: "update_config", section: "skills", updates: {
  entries: {
    "<reviewed-trusted-integration>": {
      apiKey: { source: "vault", provider: "player-one", id: "vault-item-id" }
    }
  }
} })
```

Create or replace material through a `secret` field with `persist` in a `form` card or the operator vault UI. Grant a trusted integration principal `skill:<skill-name>` the minimum use authority and store its native reference. Reusing an existing provider item is valid: grant the additional consumer rather than copying its value.

If an active skill still depends on `entries.env`, a credential file or agent-readable resolution, leave its existing source intact and load `heal-vault-migration` to inventory, convert and test every consumer before retirement.

## Restart impact

`watch: true` toggles take effect on next runtime start. Adding a skill via `extraDirs` -- if watch is on, it's hot. Otherwise restart.

## Failure modes

- **`extraDirs` containing a non-existent path.** Skipped silently at scan time (not a load failure). Verify the path exists.
- **`maxSkillFileBytes` too low.** Large skills get skipped at scan. The platform's own `SKILL.md` files can be 5-10KB.
- **Disabling a force-loaded skill.** Some agents preload specific skills via `preloadSkills`. Disabling via `skills.entries.<name>.enabled: false` makes those agents fail to start a session. Coordinate with `agents.list[].preloadSkills`.

## Related

- `skill-router` skill -- for actually adding/refactoring skills (separate from config).
- `skill-marketplace` skill -- for importing skills from a marketplace.
