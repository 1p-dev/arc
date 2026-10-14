---
name: config-misc
description: "Writing to the remaining smaller sections: `env`, `ui`, `web`, `canvasHost`, `discovery`, `cron`, `update`, `cli`, `meta`, `wizard`. Also reminders that `meta.*` and `wizard.*` are system-managed and should not be hand-edited."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F9F0"
disable-model-invocation: true
---

# Smaller sections -- `env`, `ui`, `web`, `canvasHost`, `discovery`, `cron`, `update`, `cli`, `meta`, `wizard`

These are smaller or rarely-touched. Read the section you're about to write.

## System-managed -- DO NOT WRITE

### `meta.*`

```
meta.lastTouchedVersion
meta.lastTouchedAt
```

Auto-set on every config write. Editing them creates churn -- the next write overwrites your value.

### `wizard.*`

```
wizard.lastRunAt
wizard.lastRunVersion
wizard.lastRunCommit
wizard.lastRunCommand
wizard.lastRunMode   -- "local" | "remote"
```

Tracked automatically by the setup wizard. Don't hand-edit.

## `env.*`

Environment variable import and overrides.

```
env.shellEnv.enabled                 -- opt-in: import vars from login shell (exec `$SHELL -l -c 'env -0'`)
env.shellEnv.timeoutMs               -- default 15000
env.vars                             -- explicit Record<string,string>
env.<KEY>                            -- shorthand: string env vars directly under env
```

`env.shellEnv.enabled: true` runs your `$SHELL -l` on startup -- handy for developer machines, off in locked-down service environments.

## `ui.*`

```
ui.seamColor                         -- hex color string (RRGGBB)
ui.assistant.name                    -- display name
ui.assistant.avatar                  -- emoji, short text, or URL/data URI
```

`seamColor` is `HexColorSchema` -- must match `/^#?[0-9a-fA-F]{6}$/`. `#FF8800` or `FF8800`, both fine. `red` is not.

## `web.*` -- web channel runtime (not the UI)

```
web.enabled
web.heartbeatSeconds
web.reconnect.initialMs
web.reconnect.maxMs
web.reconnect.factor                 -- exponential backoff multiplier > 1
web.reconnect.jitter                 -- 0..1
web.reconnect.maxAttempts            -- 0 = no retries
```

This controls the web channel's WebSocket lifecycle. The reconnect policy is what the platform itself uses, not the UI -- the UI has its own client-side reconnect.

## `canvasHost.*`

Serves canvas files (preview pane) from the runtime.

```
canvasHost.enabled
canvasHost.root                       -- filesystem root for canvas content
canvasHost.port                       -- HTTP port
canvasHost.liveReload                 -- dev convenience
```

Keep `root` narrow -- don't point at a broad repo root. `liveReload` is for dev workflows; off in production.

## `discovery.*`

```
discovery.mdns.mode                  -- "minimal" (default) | "full" | "off"
discovery.wideArea.enabled
discovery.wideArea.domain            -- unicast DNS-SD domain, e.g. player-one.internal
```

`mdns.mode: "full"` exposes `cliPath` / `sshPort` to LAN browsers. Use `"minimal"` unless you specifically want full advertisement.

`wideArea.enabled: true` publishes presence beyond local mDNS scopes. Off unless cross-network discovery is a requirement.

## `cron.*` -- scheduled agent jobs

Typical shape:

```
cron.enabled
cron.entries                          -- map of cron entry id to {schedule, agentId, prompt, ...}
```

Cron entries trigger agent runs on schedule. Coordinate with `heartbeat.activeHours` and `agents.list[].heartbeat`.

## `update.*`

```
update.channel                        -- "stable" | "beta" | "dev"
update.checkOnStart (default true)
update.auto.enabled (default false)
update.auto.stableDelayHours (default 6)
update.auto.stableJitterHours (default 12)
update.auto.betaCheckIntervalHours (default 1)
```

`update.auto.enabled: true` lets the runtime upgrade itself in the background. Use cautiously -- an upgrade triggers a restart. Pair with conservative `stableDelayHours` + `stableJitterHours` so the rollout is spread across a maintenance window.

## `cli.*`

```
cli.banner.taglineMode                -- "random" (default) | "default" | "off"
```

Cosmetic only.

## Common writes

### Set the UI accent

```
site_admin({
  action: "update_config",
  section: "ui",
  updates: { seamColor: "#3B82F6" }
})
```

### Tune the web channel reconnect

```
site_admin({
  action: "update_config",
  section: "web",
  updates: {
    reconnect: { initialMs: 500, maxMs: 30000, factor: 1.6, jitter: 0.3, maxAttempts: 10 }
  }
})
```

### Switch to beta updates with auto-apply

```
site_admin({
  action: "update_config",
  section: "update",
  updates: {
    channel: "beta",
    auto: { enabled: true, betaCheckIntervalHours: 4 }
  }
})
```

## Restart impact

Most of these are hot-applied. `canvasHost.enabled` toggle restarts the canvas process. `update.auto.enabled: true` schedules background restarts when an upgrade is applied -- coordinate with the operator before turning this on in production.

## Failure modes

- **`ui.seamColor: "blue"`.** Not hex. Schema rejects.
- **Writing to `meta.*` or `wizard.*`.** Your value is overwritten on the next config save.
- **`update.channel: "alpha"`.** Not in the enum.
- **`canvasHost.root` pointing at `/`.** Exposes the entire filesystem to canvas serving. Use a dedicated directory.
- **`env.shellEnv.enabled: true` in a service container.** Spends 15s on every start exec'ing a non-existent login shell. Disable in containerised deployments.
