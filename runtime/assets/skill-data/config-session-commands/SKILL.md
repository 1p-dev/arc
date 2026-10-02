---
name: config-session-commands
description: "Writing to `session.*`, `commands.*`, `messages.*`, and `approvals.*` -- session scope/reset/sendPolicy/maintenance, chat commands (native/text/bash/config/mcp/plugins/debug/restart), message envelope/queue/typing/ack reactions/TTS, exec approval routing. Read before changing how conversations are scoped, what commands operators can run, or how messages are rendered."
parent: config-safety
metadata:
  easy:
    emoji: "\U0001F4AC"
disable-model-invocation: true
---

# `session.*`, `commands.*`, `messages.*`, `approvals.*`

## `session.*`

Strict object. Top-level keys:

```
session.scope -- "per-sender" | "global"
session.dmScope -- accepted, ignored: see "Where direct messages land"
session.identityLinks -- accepted, ignored by routing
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
session.agentToAgent.maxPingPongTurns         -- deprecated compatibility field; ignored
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

Session maintenance thresholds are diagnostic on Easy. `mode: "enforce"` remains accepted for config compatibility, but the runtime refuses generic pruning, entry caps, archive cleanup and disk-budget deletion because those paths cannot preserve the typed Trash record, chat catalogue, search state and linked child chats. Use Trash for persistent chat deletion. The scoped passthrough reaper keeps its separate 72-hour permanent-retention policy.

### Duration / byte-size parsing (custom refinements)

- `pruneAfter`, `resetArchiveRetention` parse via `parseDurationMs(defaultUnit: "d")`. Bad format = load fail.
- `rotateBytes`, `maxDiskBytes`, `highWaterBytes` parse via `parseByteSize(defaultUnit: "b")`. Bad format = load fail.

Examples: `"7d"`, `"30d"`, `"2gb"`, `"512mb"`.

### `session.scope: "global"`

All senders share one session. Use only when intentional -- per-sender is safer multi-user behaviour.

### Where direct messages land

Every channel's direct messages get their own chat per sender: `agent:<agentId>:<channel>:<accountId>:direct:<senderId>`. So the operator's Telegram, Slack, WhatsApp and email each already have their own chat. No setting changes this; `dmScope` and `identityLinks` are accepted for old configs and do nothing.

A channel shares the agent's main chat only when it is linked: a `type: "delivery"` binding whose `sessionKey` is the main chat (`agent:<agentId>:main`) and whose `destination` is that channel, account and sender. Linked, the sender's messages and the copies of what the agent sends them land in the main chat, and the main chat replies there. Instances upgraded from before per-sender chats got this link recorded once for the one channel their main chat was using, so their history kept going.

- Link or unlink: write the bindings array with or without that binding (see `config-bindings`), or from a shell `easy agents pin-delivery --session agent:<agentId>:main --channel <id> --account <id> --to <senderId>`, `easy agents unpin-delivery --session agent:<agentId>:main`, `easy agents list-delivery`.
- An unlink sticks. The sender's next message starts their own chat for that channel, and nothing links it back by itself, across restarts too. The main chat keeps its history and stops replying on that channel. Only adding the binding again relinks.
- Moving a channel out of the main chat leaves its earlier messages in the main chat; the new chat starts empty. Say so to the operator before unlinking.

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
commands.restart       -- bool (default true); /restart and runtime restart tool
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

```
site_admin({
  action: "update_config",
  section: "session",
  updates: { resetByType: { group: { mode: "daily", atHour: 4 } } }
})
```

### Forward all exec approvals to an ops Slack channel

```
site_admin({
  action: "update_config",
  section: "approvals",
  updates: {
    exec: {
      enabled: true,
      mode: "targets",
      targets: [{ channel: "slack", to: "C0123456789" }]
    }
  }
})
```

### Set per-channel queue mode

```
site_admin({
  action: "update_config",
  section: "messages",
  updates: { queue: { byChannel: { discord: "interrupt" } } }
})
```

## Restart impact

Session scope/reset changes apply on next session boundary. Maintenance changes apply on next maintenance sweep. Command toggles apply hot. Queue and reaction changes apply hot.

## Failure modes

- **`atHour: 24`.** Not a 24h hour. Valid range is 0..23.
- **`pruneAfter: "7"` (no unit).** Default unit is days, so `"7"` resolves -- but `"7x"` is rejected with "invalid duration".
- **`rotateBytes: "2 mb"` (with space).** Parser is lenient on whitespace, but malformed strings fail. Stick to `"2mb"`.
- **`commands.bash: true` without `tools.elevated.enabled: true`.** Bash command exists but has no permission to run anything.
- **`session.scope: "global"` in a multi-user channel.** Every user shares one session. Rarely what you want.
