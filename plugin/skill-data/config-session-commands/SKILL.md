---
name: config-session-commands
description: "Writing to `session.*`, `commands.*`, `messages.*`, and `approvals.*` -- session scope/reset/sendPolicy/maintenance, chat commands (native/text/bash/config/mcp/plugins/debug/restart), message envelope/queue/typing/ack reactions/TTS, exec approval routing. Read before changing how conversations are scoped, what commands operators can run, or how messages are rendered."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F4AC"
disable-model-invocation: true
---

# `session.*`, `commands.*`, `messages.*`, `approvals.*`

Schemas in [openclaw/src/config/zod-schema.session.ts](../../../openclaw/src/config/zod-schema.session.ts) and [openclaw/src/config/zod-schema.approvals.ts](../../../openclaw/src/config/zod-schema.approvals.ts).

## `session.*`

Strict object. Top-level keys:

```
session.scope -- "per-sender" | "global"
session.dmScope -- "main" | "per-peer" | "per-channel-peer" | "per-account-channel-peer"
session.identityLinks -- Record<id, string[]> of cross-channel identity merging
session.resetTriggers[]
session.idleMinutes (positive int)
session.reset.{mode,atHour,idleMinutes}      -- "daily" | "idle", atHour 0..23
session.resetByType.direct                    -- same SessionResetConfigSchema
session.resetByType.group
session.resetByType.thread
session.resetByType.dm                        -- deprecated alias for direct
session.resetByChannel.<channel>              -- per-channel reset override
session.store                                 -- alt session-store path
session.typingIntervalSeconds (positive int)
session.typingMode -- "never" | "instant" | "thinking" | "message"
session.parentForkMaxTokens
session.mainKey
session.sendPolicy                            -- allow/deny channel rules
session.agentToAgent.maxPingPongTurns (0..5)
session.threadBindings.enabled
session.threadBindings.idleHours
session.threadBindings.maxAgeHours
session.maintenance.mode -- "enforce" | "warn"
session.maintenance.pruneAfter                -- duration string (ms/s/m/h/d) or number
session.maintenance.maxEntries
session.maintenance.rotateBytes               -- size string (b/kb/mb/gb/tb) or number
session.maintenance.resetArchiveRetention     -- duration or false to disable
session.maintenance.maxDiskBytes
session.maintenance.highWaterBytes
session.maintenance.pruneDays                 -- deprecated; use pruneAfter
```

### Duration / byte-size parsing (custom refinements)

- `pruneAfter`, `resetArchiveRetention` parse via `parseDurationMs(defaultUnit: "d")`. Bad format = load fail.
- `rotateBytes`, `maxDiskBytes`, `highWaterBytes` parse via `parseByteSize(defaultUnit: "b")`. Bad format = load fail.

Examples: `"7d"`, `"30d"`, `"2gb"`, `"512mb"`.

### `session.scope: "global"`

All senders share one session. Use only when intentional -- per-sender is safer multi-user behaviour.

### `session.dmScope` ladder

Increasing isolation:
- `"main"` -- one shared DM session.
- `"per-peer"` -- one session per peer.
- `"per-channel-peer"` -- isolate by channel and peer.
- `"per-account-channel-peer"` -- additionally isolate by account.

Use isolated modes for shared inboxes and multi-account deployments.

## `commands.*`

Strict object with defaults. Top-level keys:

```
commands.native        -- "auto" (default) | bool
commands.nativeSkills  -- "auto" (default) | bool
commands.text          -- bool
commands.bash          -- bool (default false); requires tools.elevated
commands.bashForegroundMs (0..30000; default 2000; 0 = background immediately)
commands.config        -- bool (default false); /config chat command to read/write disk config
commands.mcp           -- bool (default false); /mcp chat command
commands.plugins       -- bool (default false); /plugins chat command
commands.debug         -- bool (default false); /debug runtime overrides
commands.restart       -- bool (default true); /restart and gateway restart tool
commands.useAccessGroups
commands.ownerAllowFrom[]      -- channel-native IDs (e.g. "whatsapp:+15551234567"). '*' is IGNORED
commands.ownerDisplay -- "raw" (default) | "hash"
commands.ownerDisplaySecret    -- HMAC secret when ownerDisplay=hash; SecretRef preferred
commands.allowFrom             -- elevated allow rules
```

### Lock-out warning

`commands.restart: false` removes a recovery lever. If something else then misbehaves and the operator needs `/restart` from chat, they can't. Default true is correct; turn off only with intention.

### `commands.config: true` -- the agent can rewrite config from chat

Enables the `/config` chat command. Powerful and dangerous. The agent itself shouldn't enable this unless the operator has explicitly asked.

### `commands.bash: true` requires `tools.elevated.enabled: true`

Configure them together. Bash command without elevated path = no effect.

## `messages.*`

Strict object. Affects how outbound messages are shaped.

```
messages.messagePrefix
messages.responsePrefix
messages.groupChat.mentionPatterns[]
messages.groupChat.historyLimit
messages.queue.{mode,byChannel,debounceMs,debounceMsByChannel,cap,drop}
messages.inbound.{debounceMs,byChannel}
messages.ackReaction                  -- emoji reaction on inbound
messages.ackReactionScope -- "group-mentions"|"group-all"|"direct"|"all"|"off"|"none"
messages.removeAckAfterReply
messages.statusReactions.enabled
messages.statusReactions.emojis.{thinking,tool,coding,web,done,error,stallSoft,stallHard,compacting}
messages.statusReactions.timing.{debounceMs,stallSoftMs,stallHardMs,doneHoldMs,errorHoldMs}
messages.suppressToolErrors
messages.tts                          -- TtsConfigSchema (see config-audio-talk)
```

`queue.mode` enum: `steer | followup | collect | steer-backlog | steer+backlog | queue | interrupt`.
`queue.drop` enum: `old | new | summarize`.

## `approvals.exec`

Strict.

```
approvals.exec.enabled (default false)
approvals.exec.mode -- "session" | "targets" | "both"
approvals.exec.agentFilter[]
approvals.exec.sessionFilter[]    -- substring or regex-style patterns
approvals.exec.targets[]
approvals.exec.targets[].channel  -- non-empty
approvals.exec.targets[].to       -- non-empty
approvals.exec.targets[].accountId
approvals.exec.targets[].threadId -- string or number
```

Each target is strict. Keep `agentFilter` narrow to avoid sending unrelated approvals to shared channels.

## Common writes

### Daily 4am session reset for group chats only

```bash
openclaw config set session.resetByType.group '{"mode":"daily","atHour":4}' --strict-json --dry-run
```

### Forward all exec approvals to an ops Slack channel

```bash
openclaw config set --batch-json '[
  {"path":"approvals.exec.enabled","value":true},
  {"path":"approvals.exec.mode","value":"targets"},
  {"path":"approvals.exec.targets","value":[{"channel":"slack","to":"C0123456789"}]}
]' --strict-json --dry-run
```

### Set per-channel queue mode

```bash
openclaw config set messages.queue.byChannel.discord "interrupt" --dry-run
```

## Restart impact

Session scope/reset changes apply on next session boundary. Maintenance changes apply on next maintenance sweep. Command toggles apply hot. Queue and reaction changes apply hot.

## Failure modes

- **`atHour: 24`.** Not a 24h hour. Valid range is 0..23.
- **`pruneAfter: "7"` (no unit).** Default unit is days, so `"7"` resolves -- but `"7x"` is rejected with "invalid duration".
- **`rotateBytes: "2 mb"` (with space).** Parser is lenient on whitespace, but malformed strings fail. Stick to `"2mb"`.
- **`commands.bash: true` without `tools.elevated.enabled: true`.** Bash command exists but has no permission to run anything.
- **`session.scope: "global"` in a multi-user channel.** Every user shares one session. Rarely what you want.
