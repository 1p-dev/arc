---
name: config-channels
description: "Writing to `channels.*` -- per-provider messaging config (telegram, discord, slack, whatsapp, signal, imessage, msteams, irc, googlechat, bluebubbles + extension channels like matrix, zalo, nostr). Read before adding a channel, rotating a token, or changing group/DM policy."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F4E1"
disable-model-invocation: true
---

# `channels.*` -- per-provider messaging config

Schemas: [openclaw/src/config/zod-schema.providers.ts](../../../openclaw/src/config/zod-schema.providers.ts) (root), [openclaw/src/config/zod-schema.providers-core.ts](../../../openclaw/src/config/zod-schema.providers-core.ts) (telegram/discord/slack/signal/imessage/bluebubbles/msteams/irc/googlechat), [openclaw/src/config/zod-schema.providers-whatsapp.ts](../../../openclaw/src/config/zod-schema.providers-whatsapp.ts) (WhatsApp), [openclaw/src/config/zod-schema.channels.ts](../../../openclaw/src/config/zod-schema.channels.ts) (heartbeat visibility).

## The one place where strict mode is relaxed

`ChannelsSchema` uses **`.passthrough()`**, not `.strict()`. This is intentional: extension channels (matrix, zalo, nostr, etc.) plug in their own keys at runtime. The top-level `channels.<unknown-provider>` does NOT fail the load.

**But the per-channel schemas inside (`channels.telegram`, `channels.discord`, etc.) are strict.** Adding an unknown key under a known provider still fails.

## Top-level fields

```
channels.defaults.groupPolicy            -- "open" | "disabled" | "allowlist"
channels.defaults.heartbeat              -- ChannelHeartbeatVisibilitySchema
channels.modelByChannel.<channel>.<key>  -- per-channel model overrides
channels.telegram
channels.discord
channels.irc
channels.googlechat
channels.slack
channels.signal
channels.imessage
channels.bluebubbles
channels.msteams
channels.whatsapp
channels.<extension-channel>            -- e.g. matrix, zalo, nostr (passthrough)
```

## Tokens and credentials -- always SecretRef

Every channel that needs a token / bot token / API key / secret should use a SecretRef object, not a raw string. Use the CLI builder mode:

```bash
openclaw config set channels.discord.token \
  --ref-provider default --ref-source env --ref-id DISCORD_BOT_TOKEN \
  --dry-run
```

Common token fields:
- `channels.telegram.token`
- `channels.discord.token` (bot token)
- `channels.slack.botToken`, `channels.slack.appToken`, `channels.slack.signingSecret`
- `channels.mattermost.botToken`
- `channels.whatsapp.*` (multiple credentials depending on transport)

Inlining tokens is the #1 way agents accidentally commit secrets via config. Don't do it.

## Per-channel shape outline

The exact strict schemas live in the schema files; the common shape across providers is:

```
channels.<provider>.enabled               -- bool (some channels gate by token presence instead)
channels.<provider>.token / botToken
channels.<provider>.baseUrl / apiUrl      -- e.g. self-hosted Mattermost
channels.<provider>.accounts[]            -- multi-account setups
channels.<provider>.dmPolicy              -- "pairing" | "allowlist" | "open" | "disabled"
channels.<provider>.dmAllowFrom[]
channels.<provider>.groupPolicy           -- "open" | "disabled" | "allowlist"
channels.<provider>.groupAllowFrom[]
channels.<provider>.groupChat.mentionPatterns[]
channels.<provider>.groupChat.historyLimit
channels.<provider>.allowBots             -- false by default (slack, matrix etc.)
channels.<provider>.replyToMode           -- "off" | "first" | "all"
channels.<provider>.typing                -- TypingModeSchema: "never"|"instant"|"thinking"|"message"
channels.<provider>.queue.{mode,byChannel,debounceMs,cap,drop}
channels.<provider>.history.{limit,scope}
channels.<provider>.heartbeat             -- visibility per channel
```

### `dmPolicy` + `dmAllowFrom` validation

If `dmPolicy: "allowlist"`, `dmAllowFrom[]` must be non-empty -- otherwise all DMs are silently dropped because nothing can match. The schema enforces this with `requireAllowlistAllowFrom`.

If `dmPolicy: "open"`, allow rules are not enforced.

### Slack specifics

```
channels.slack.allowBots (default: false)
channels.slack.thread.historyScope    -- "thread" | "channel"
channels.slack.thread.inheritParent   -- if true, thread session inherits parent transcript (default: false)
channels.slack.thread.initialHistoryLimit (default: 20, 0 to disable)
```

### Matrix specifics

```
channels.matrix.allowBots             -- false | true | "mentions" (mentions-only bot replies)
```

### Mattermost specifics

```
channels.mattermost.botToken           -- from Bot Accounts admin
channels.mattermost.baseUrl            -- e.g. https://chat.example.com
channels.mattermost.chatmode           -- "oncall" | "onchar" | "onmessage"
channels.mattermost.oncharPrefixes (default: [">", "!"])
channels.mattermost.requireMention (default: true)
```

### MSTeams reply style

```
channels.msteams.replyStyle           -- "thread" | "top-level"
```

### Queue modes (shared)

`queue.mode` enum: `"steer" | "followup" | "collect" | "steer-backlog" | "steer+backlog" | "queue" | "interrupt"`.
`queue.drop` enum: `"old" | "new" | "summarize"`.
`queue.byChannel` overrides per surface (`whatsapp`, `telegram`, `discord`, `irc`, `slack`, `mattermost`, `signal`, `imessage`, `msteams`, `webchat`).

## `channels.modelByChannel`

Per-channel model override:

```jsonc
"channels": {
  "modelByChannel": {
    "telegram": { "primary": "openai/gpt-5.4-mini" },
    "slack":    { "primary": "anthropic/sonnet-4.6" }
  }
}
```

The shape is `Record<channel, Record<modelRole, string>>`.

## Common writes

### Set a Telegram bot token

```bash
openclaw config set channels.telegram.token \
  --ref-provider default --ref-source env --ref-id TELEGRAM_BOT_TOKEN \
  --dry-run
```

### Lock down DMs to a specific list

```bash
openclaw config set --batch-json '[
  {"path":"channels.telegram.dmPolicy","value":"allowlist"},
  {"path":"channels.telegram.dmAllowFrom","value":["555000123","123456789"]}
]' --strict-json --dry-run
```

### Allow group replies only on mention

```bash
openclaw config set --batch-json '[
  {"path":"channels.slack.groupPolicy","value":"open"},
  {"path":"channels.slack.groupChat.mentionPatterns","value":["<@U.+?>"]}
]' --strict-json --dry-run
```

## Restart impact

Token rotations restart the channel listener for that provider. Policy changes (`dmPolicy`, `groupPolicy`) apply on next inbound. Multi-account changes may require a restart.

## Failure modes

- **Wrong token shape.** `channels.discord.token: "abcd"` (raw string) works for the schema but exposes the secret. Always SecretRef.
- **`dmPolicy: "allowlist"` with empty `dmAllowFrom`.** Schema rejects. Fix: add IDs or change policy.
- **Unknown extension channel name.** `channels.matrix` is fine because of passthrough, but a typo like `channels.matriix` silently does nothing -- check the actual channel id.
- **Multi-account confusion.** When a channel has `accounts[]`, `bindings[].match.accountId` must reference the account `id` field, not the operator's name.
