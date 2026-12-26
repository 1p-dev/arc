---
name: config-channels
description: "Writing to `channels.*` -- per-provider messaging config (telegram, discord, slack, whatsapp, signal, imessage, msteams, irc, googlechat, bluebubbles + extension channels like matrix, zalo, nostr). Read before adding a channel, rotating a token, or changing group/DM policy."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F4E1"
disable-model-invocation: true
---

# `channels.*` -- per-provider messaging config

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

Every channel that needs a token / bot token / API key / secret should use a SecretRef object, not a raw string. Inline the SecretRef as the update value:

```
site_admin({
  action: "update_config",
  section: "channels",
  updates: { discord: { token: { source: "env", provider: "default", id: "DISCORD_BOT_TOKEN" } } }
})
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
channels.<provider>.enabled               -- bool only when that provider's strict schema defines it
channels.<provider>.token / botToken
channels.<provider>.baseUrl / apiUrl      -- e.g. self-hosted Mattermost
channels.<provider>.accounts              -- provider-specific multi-account map or list; check its schema
channels.<provider>.dmPolicy              -- "pairing" | "allowlist" | "open" | "disabled"
channels.<provider>.allowFrom[] / dmAllowFrom[] -- provider-specific; check its schema
channels.<provider>.groupPolicy           -- "open" | "disabled" | "allowlist"
channels.<provider>.groupAllowFrom[]      -- SENDERS allowed in groups, not groups. See below
channels.<provider>.groupChat.mentionPatterns[]
channels.<provider>.groupChat.historyLimit
channels.<provider>.allowBots             -- false by default (slack, matrix etc.)
channels.<provider>.replyToMode           -- "off" | "first" | "all"
channels.<provider>.typing                -- TypingModeSchema: "never"|"instant"|"thinking"|"message"
channels.<provider>.queue.{mode,byChannel,debounceMs,cap,drop}
channels.<provider>.history.{limit,scope}
channels.<provider>.heartbeat             -- visibility per channel
```

### `dmPolicy` + DM allowlist validation

The allowlist field varies by provider. Slack uses top-level `allowFrom`; do not invent `dmAllowFrom` under `channels.slack`. If `dmPolicy: "allowlist"`, the provider's matching allowlist must be non-empty. The schema rejects an empty list.

If `dmPolicy: "open"`, runtime allow rules are not enforced. Providers such as Slack still require `allowFrom: ["*"]` in config as an explicit acknowledgement.

### Group access is TWO independent gates -- do not confuse them

Group traffic passes two separate checks, in this order. Getting the wrong value into the wrong one fails silently, with no error and no visible log line.

**Gate 1, sender-level: `groupPolicy` + `groupAllowFrom`.** `"open"` lets any group member through, `"allowlist"` requires the SENDER to be in `groupAllowFrom`, `"disabled"` blocks all groups. `groupAllowFrom` holds **senders** (phone numbers, user ids), exactly like `allowFrom` but for group traffic. It does not select groups.

**Gate 2, group-level: the `groups` / `channels` map**, keyed by group or channel id. This is the group allowlist. Once the map is non-empty, only the listed groups get replies and every other group is dropped; a `"*"` key matches all. Per-group settings such as `requireMention` live here too.

> **⛔ Never put a group/channel id in `groupAllowFrom`.** It is matched against the sender, so a group id can never match. With `groupPolicy: "allowlist"` this blocks **every** group message while looking perfectly reasonable in the config. Group ids belong in the `groups` map.

To let an agent reply in specific groups, leave gate 1 open and let gate 2 do the selecting:

```
site_admin({
  action: "update_config",
  section: "channels",
  updates: {
    whatsapp: {
      groupPolicy: "open",
      groups: { "120363XXXXXXXXXX@g.us": { requireMention: true } }
    }
  }
})
```

Add `groupPolicy: "allowlist"` with **phone numbers** in `groupAllowFrom` only when you also want to restrict which people may trigger the agent inside those groups.

Note that most channels require a mention in groups by default. A plain group message with no mention is stored as context and dropped, and at default log verbosity that is indistinguishable from the message never arriving. Set `requireMention: false` for a group if the agent should answer everything in it.

### Pairing-mode DMs

With `dmPolicy: "pairing"`, an unknown sender's first DM stops before agent dispatch, creates a pending request, and returns a short pairing code. Approval consumes that request and adds the sender to the channel account's persistent pairing allow-list.

`channel_pairing` is owner-only. Run it from the owner-facing main agent, list pending requests first, then confirm the code and sender details identify the person the operator expects:

```
channel_pairing({
  "action": "list",
  "channel": "<channel>",
  "accountId": "<account-id>"
})
```

```
channel_pairing({
  "action": "approve",
  "channel": "<channel>",
  "accountId": "<account-id>",
  "code": "<pairing-code>"
})
```

For a single default account, omit `accountId`. For a named or multi-account channel, pass the exact same `accountId` to both calls. If no current request matches, ask the sender to send another DM and use the new pending code.

Approval updates the pairing allow-list without channel credentials or config edits. It does not replay the blocked DM or notify the sender, so ask them to send a new message after approval. Non-owner agents should hand the channel, account and code to the owner-facing main agent.

Being approved to message the agent does not make a sender the owner. When a channel is first connected in the web app, the approval step there can also name the sender as owner. `channel_pairing` cannot. On a channel already connected, the owner is named in `commands.ownerAllowFrom`, which the operator can ask their main agent for in the web app (see `config-session-commands`).

### Slack specifics

```
channels.slack.mode                       -- "socket" (default) | "http"
channels.slack.botToken                   -- xoxb SecretRef
channels.slack.appToken                   -- xapp SecretRef, required for socket mode
channels.slack.signingSecret              -- required for HTTP mode
channels.slack.accounts.<accountId>        -- Slack accounts are a record keyed by account id, not an array
channels.slack.dmPolicy                   -- inbound DM policy; default "pairing"
channels.slack.allowFrom                  -- DM sender ids; preferred alias for dm.allowFrom
channels.slack.groupPolicy                -- "open" | "disabled" | "allowlist"
channels.slack.requireMention             -- default true for channels
channels.slack.channels.<channelId>        -- per-channel enabled/mention/users/tools/skills/prompt overrides
channels.slack.dm.groupEnabled            -- group DMs; default false
channels.slack.dm.groupChannels           -- optional group-DM channel allowlist
channels.slack.allowBots                  -- default false
channels.slack.streaming                  -- "off" | "partial" | "block" | "progress"
channels.slack.nativeStreaming            -- use Slack's native text stream in partial mode; default true
channels.slack.replyToModeByChatType       -- per direct/group/channel threading override
channels.slack.thread.historyScope         -- "thread" | "channel"
channels.slack.thread.inheritParent        -- if true, thread session inherits parent transcript (default: false)
channels.slack.thread.initialHistoryLimit (default: 20, 0 to disable)
channels.slack.actions                     -- gate message, reaction, pin, member and emoji actions
channels.slack.slashCommand.enabled        -- dedicated /player-one handler; default false
```

For Socket Mode setup, use the guided Slack connection in `/admin/connections`. Choose Slack's **From a manifest** option and paste Arc's generated JSON. Do not choose the AI agent or Starter app templates. Keep Slack-issued token rotation off: Arc stores static `xapp-` and `xoxb-` credentials and does not exchange refresh tokens. After changing the manifest or scopes, reinstall the app in the workspace before copying the current bot token.

Slack's `dmPolicy` and `allowFrom` govern inbound one-to-one DMs. `groupPolicy`, `requireMention` and `channels.slack.channels` govern public and private workspace channels instead. DMs do not require a mention. Group DMs use the separate `dm.groupEnabled` and `dm.groupChannels` controls. An outbound DM bypasses inbound policy, so it cannot validate that inbound access is ready.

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

## `channels.modelByChannel` -- legacy per-channel override

Per-channel model override. It still exists and is still honoured (the boot
rewriter even keeps any id pinned here fresh against the curated catalogue), but
model selection is the Model Router's job now: prefer a routing rule with a
`channel` condition over this key. New per-channel model choices belong in the
router. See `config-routing`.

```
// the current way -- a routing rule, not this config key:
routing({ action: "set_rule", ruleId: "telegram-fast",
  when: [{ provider: "channel", value: "telegram" }],
  models: ["openai/gpt-5.4-mini"] })
```

The legacy config shape is `Record<channel, Record<modelRole, string>>`.

## Common writes

### Set a Telegram bot token

```
site_admin({
  action: "update_config",
  section: "channels",
  updates: { telegram: { token: { source: "env", provider: "default", id: "TELEGRAM_BOT_TOKEN" } } }
})
```

### Lock down Slack DMs to a specific list

Merge this fragment into the complete current `channels.slack` object. Do not replace an existing Slack object with only these two fields.

```
{
  dmPolicy: "allowlist",
  allowFrom: ["U0123456789"]
}
```

### Allow group replies only on mention

```
site_admin({
  action: "update_config",
  section: "channels",
  updates: {
    slack: {
      groupPolicy: "open",
      requireMention: true
    }
  }
})
```

### Remove a channel entirely -- `update_config` CANNOT do this

Disconnecting a provider for good means removing `channels.<provider>`, which is a direct child of the section. `site_admin update_config` cannot delete one, and both obvious attempts silently achieve nothing:

- `updates: { slack: null }` -- nulls are ignored, never deleted. Refused with `no_op_update`.
- `replace: true` with the other channels listed -- `replace` is per key of `updates`, not per section, so an omitted `slack` is simply left alone.

Use the `gateway` tool's root merge-patch, which deletes on null (owner-only; needs the ack flag and a `baseHash` from `config.get`):

```
gateway({ action: "config.patch", raw: "{\"channels\":{\"slack\":null}}",
          acknowledged_skills_loaded: true, baseHash: "<from config.get>" })
```

Removing an ACCOUNT inside a multi-account channel is different and `site_admin` handles it: `channels.<provider>.accounts` is a sub-map, so re-send it with `replace: true` and the account omitted. Full rules in `config-safety`.

### Renaming an account id starts every conversation on it from scratch

The account id is a segment of every session key on that account:

```
agent:<agent>:<channel>:<account>:direct:<peer>
```

Changing the key under `channels.<provider>.accounts`, or removing an account and
re-adding it under a different id, therefore gives every conversation on it a new
key. The old sessions are not deleted; they are simply no longer what inbound
traffic resolves to. The person messaging sees an agent that has forgotten them.

**Say this to the operator before you write, not after.** The remedy only works
while the old session still exists, and the same piece of work often deletes the
agent too -- `agents delete` moves its sessions to Trash, and then there is
nothing left to pin. A warning afterwards is frequently a warning about something
already unrecoverable.

The operator supplies the link, because nothing records that a new account id is
"the same bot" as an old one:

```
1p agents pin-delivery --session <old session key> --channel <channel> --to <peer> --account <new account id>
```

Ask them which conversation belongs to the new account rather than inferring it.
A wrong guess hands one person another person's chat.

Two neighbouring cases lose nothing, and are worth saying so the warning does not
spread to them: re-adding an account under the SAME id continues its
conversations, because removal never touches the session store and the key is
unchanged; and a runtime upgrade changes no key segment at all.

To merely stop a channel without deleting it, set `enabled: false` (except email, which is account-presence based -- see Failure modes).

## Restart impact

Token rotations restart the channel listener for that provider. Policy changes (`dmPolicy`, `groupPolicy`) apply on next inbound. Multi-account changes may require a restart.

## Failure modes

- **Wrong token shape.** `channels.discord.token: "abcd"` (raw string) works for the schema but exposes the secret. Always SecretRef.
- **`dmPolicy: "allowlist"` with an empty provider allowlist.** Schema rejects. For Slack, add stable IDs to `allowFrom` or change policy.
- **Unknown extension channel name.** `channels.matrix` is fine because of passthrough, but a typo like `channels.matriix` silently does nothing -- check the actual channel id.
- **Invented `enabled` field.** Provider schemas differ. Email is account-presence based and discards both `channels.email.enabled` and per-account `enabled`; remove an email account to disconnect it.
- **Multi-account confusion.** Provider shapes differ. Slack uses an `accounts.<accountId>` record, and `bindings[].match.accountId` must reference that record key rather than the operator's display name.
