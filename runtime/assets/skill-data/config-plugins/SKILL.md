---
name: config-plugins
description: "Writing to `plugins.*` -- enabling/disabling extensions, allow/deny lists, load paths, plugin-managed slots (memory, contextEngine), per-plugin config payloads, plugin hooks policy, subagent model-override trust, and the install records that `1p plugins update` reads. Read before enabling, configuring, or upgrading any plugin."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F50C"
disable-model-invocation: true
---

# `plugins.*` -- extension policy and per-plugin config

## Shape

```jsonc
{
  "plugins": {
    "enabled": true,                       // global gate (default: true)
    "allow": ["team-orchestration", "email"],  // optional allowlist of plugin ids
    "deny": ["legacy-foo"],                // optional denylist (wins over allow)
    "load": {
      "paths": ["/abs/path/to/extra/plugins"]  // additional discovery roots
    },
    "slots": {
      "memory": "engram-plugin",           // exclusive runtime slot owner
      "contextEngine": "context-search-plugin"
    },
    "entries": {
      "team-orchestration": {
        "enabled": true,                   // per-plugin override of global policy
        "hooks": {
          "allowPromptInjection": true     // gate for before_prompt_build hook
        },
        "subagent": {
          "allowModelOverride": false,     // can this plugin steer subagent model selection?
          "allowedModels": ["openai/gpt-5.4", "anthropic/sonnet-4.6"]
        },
        "apiKey": { "source": "vault", "provider": "player-one", "id": "vault-item-id" },
        "env": { "PLUGIN_DEBUG": "1" },
        "config": { /* plugin-defined payload */ }
      }
    },
    "installs": { /* see below */ }
  }
}
```

`plugins.entries.*.config` is a free-form payload validated by the plugin itself, not the runtime. The runtime's strict schema only constrains the wrapper keys (`enabled`, `hooks`, `subagent`, `apiKey`, `env`, `config`).

## Enabling a plugin requires the install record

Setting `plugins.entries.<id>.enabled: true` only works if:

1. The plugin is discoverable (built-in, under one of `plugins.load.paths`, or installed under `<State dir>/extensions/<id>`).
2. The plugin is not in `plugins.deny[]`.
3. If `plugins.allow[]` is set, the plugin id is in it.

If the plugin is not discovered, enablement fails at load. Use `1p plugins list` (or the `/plugins` chat command if enabled) to see what's available.

## `plugins.slots` -- exclusive ownership

```
plugins.slots.memory          -- plugin id of the active memory provider, or "none"
plugins.slots.contextEngine   -- plugin id of the active context engine
```

Only one plugin owns each slot. Switching the memory slot can change how `context_search` resolves -- coordinate with the operator.

## Hooks policy

Per-plugin gate for typed hooks:

```
plugins.entries.<id>.hooks.allowPromptInjection (default: depends on plugin)
```

`false` blocks `before_prompt_build` and ignores prompt-mutating fields from legacy `before_agent_start`. `modelOverride` and `providerOverride` are still respected because they are stable.

If a plugin needs to mutate prompts (system prompt, message envelope), this gate must be true.

## Subagent model override trust

```
plugins.entries.<id>.subagent.allowModelOverride  (default false)
plugins.entries.<id>.subagent.allowedModels[]     -- "provider/model" refs, or ["*"] for any
```

Keep `allowModelOverride: false` unless the plugin is trusted to steer model selection in background subagent runs.

## `plugins.installs` -- managed by the CLI

```
plugins.installs.<id>.source           -- "npm" | "archive" | "path"
plugins.installs.<id>.spec             -- npm spec (if source=npm)
plugins.installs.<id>.sourcePath       -- archive/path
plugins.installs.<id>.installPath      -- usually <State dir>/extensions/<id>
plugins.installs.<id>.version
plugins.installs.<id>.resolvedName
plugins.installs.<id>.resolvedVersion
plugins.installs.<id>.resolvedSpec     -- <name>@<version>
plugins.installs.<id>.integrity        -- npm dist integrity
plugins.installs.<id>.shasum
plugins.installs.<id>.resolvedAt       -- ISO timestamp
plugins.installs.<id>.installedAt      -- ISO timestamp
plugins.installs.<id>.marketplaceName / marketplaceSource / marketplacePlugin
```

**Don't write these by hand.** They are managed by `1p plugins install` and `1p plugins update`. Editing them invites version drift -- the install command will fight your edits.

## Common writes

### Enable a plugin

```
site_admin({
  action: "update_config",
  section: "plugins",
  updates: { entries: { "team-orchestration": { enabled: true } } }
})
```

### Restrict to a strict allowlist

```
site_admin({
  action: "update_config",
  section: "plugins",
  updates: { allow: ["team-orchestration", "email"], deny: [] }
})
```

### Hand a plugin an API key

A plugin that calls a provider (the web search plugins, Brave, Exa, Tavily, Firecrawl) runs on that provider's connection: connect the provider on the Accounts page (Admin → Accounts & Pools) and the plugin needs no key of its own. `apiKey` is for a plugin with no provider behind it:

```
site_admin({
  action: "update_config",
  section: "plugins",
  updates: {
    entries: {
      "<plugin-id>": { apiKey: { source: "vault", provider: "player-one", id: "vault-item-id" } }
    }
  }
})
```

### Change the memory slot

```
site_admin({
  action: "update_config",
  section: "plugins",
  updates: { slots: { memory: "engram-plugin" } }
})
```

(Memory slot changes are restart-triggering for memory-using agents.)

## Restart impact

Most plugin changes require runtime restart -- enable/disable, hooks policy, slot ownership. The "restart required" note is explicit in `plugins.entries.*.enabled` help text. Tell the operator.

## Failure modes

- **Enabling an undiscovered plugin.** Load fails with `plugin not found`. Install it first.
- **Slot owner doesn't exist.** Setting `plugins.slots.memory: "nope"` makes memory unavailable. Use `"none"` to explicitly disable, or a real plugin id.
- **Plugin config payload schema violation.** The wrapper validates; the plugin validates its own `config`. A bad payload fails when the plugin loads, not when the file does. Check the plugin's own docs.
- **`allowedModels` overly broad.** `["*"]` allows the plugin to swap any model. Keep it narrow.
