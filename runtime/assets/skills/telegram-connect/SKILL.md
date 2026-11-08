---
name: telegram-connect
description: "Connect a Telegram bot to Player One and route it to a specific agent: BotFather token capture (never pasted in chat), a second account alongside any existing bot, the account-scoped binding that decides which agent answers, DM and group policy, and pairing. Triggers: connect Telegram, add a Telegram bot, put this agent on Telegram, rotate the bot token, my bot answers as the wrong agent."
tags: [telegram, channel, bot, connect, binding, botfather, routing]
metadata:
  player-one:
    summary: "Connecting or adding a Telegram bot and putting a specific agent on it: creating the bot in BotFather, secure token capture, a new account beside existing bots, the binding that picks which agent answers and which project its chats file under, DM allowlist or pairing, group privacy mode, token rotation, taking a customer-facing bot live or off the air. Fixes a bot that is silent, ignores a group or answers as the wrong agent. Setup and repair; sending on Telegram is `channel-telegram`."
    emoji: "\U0001F4AC"
---

# Connecting a Telegram bot

Two halves, and both are needed. Connecting the **account** teaches Player One how to
talk to a bot; the **binding** decides which agent answers on it. An account
with no binding falls through to the default agent, which for a customer-facing
bot means the wrong agent greets your users.

Config mechanics live in `config-channels` (the `channels.telegram.*` schema)
and `config-bindings` (routing rules). Read `config-safety` before any write:
a malformed channels block can stop the runtime starting.

## 1. The operator makes the bot

Send them to [@BotFather](https://t.me/BotFather) and **tell them to press
Open** -- the button beside the message box, next to the paperclip. That is the
setup app, and it is much easier than typing commands: it opens a panel listing
*My bots* with a **Create a New Bot** entry, and creating one is a single form
(bot name, optional About, a username ending in `bot`) with a **Create Bot**
button. Picking a bot afterwards shows its token with **Copy** and **Revoke**
beside it, plus its settings.

Point them at Open first, then let the app's prompts lead -- don't dictate
keystrokes. The old chat commands (`/newbot`, `/token`, `/revoke`) still work
for anyone who prefers typing, and older clients only offer those. If their
screen does not match, **web search the current BotFather steps** rather than
guessing a path.

One dead end worth naming: a bot's own **Mini Apps** setting is not part of
this. BotFather answers it by asking for a URL, so an operator who wanders in
gets stuck on *"Send me the Mini App URL"* with nothing to give. `/empty` backs
out.

**Never accept a token pasted into chat.** If one appears anyway, say so plainly, have them hit **Revoke** on that bot's panel, and take the replacement through a secure field -- a leaked bot token is full control of that bot. Capture it with a `secret` field in a `form` card (`ui_show`) so it is kept as a native reference; the config stores that reference, never the value.

Ask which it is -- **test bot or the live one** -- before writing anything.

## 2. Add it as its own account

Telegram is multi-account: `channels.telegram.accounts` is a record keyed by an
account id you choose. **Add a new key; never edit an existing account** or you
will repoint a bot that is already serving people.

```
site_admin({ action: "update_config", section: "channels", updates: {
  telegram: { accounts: { "<account-id>": {
    name: "<human label>",
    enabled: true,
    botToken: { source: "vault", provider: "player-one", id: "<vault item id>" },
    dmPolicy: "allowlist",
    allowFrom: ["<telegram user id>"],
    groupPolicy: "disabled",
  } } } })
```

Config wins over the `TELEGRAM_BOT_TOKEN` env fallback, and that fallback only
ever applies to the default account. `defaultAccount` stays whatever it was.

**DM policy** (`dmPolicy`):

- `allowlist` -- only numeric ids in `allowFrom` get through. The safe default
  while testing. **An empty `allowFrom` is rejected by config validation**, so
  you need the operator's id before you write it.
- `pairing` -- the default: the first DM produces a code you approve with
  `channel_pairing`. Pairing is **DM-only** and never grants group access.
- `open` -- requires `allowFrom` to literally contain `"*"`. Deliberate, not a
  default you drift into.
- `disabled`.

**Finding the operator's Telegram user id**, which `allowFrom` needs and they
almost never know: have them DM the bot once, then read `from.id` from
`1p logs --follow`. That beats sending them to a third-party id bot,
which hands their identity to a stranger. `@username` is not an id: a
username left in `allowFrom` authorises nobody -- it is ignored, with one
warning in the logs -- so replace any you find with the numeric id.

**Groups** are two independent gates, and both must pass: `groups` says which
chats are allowed (keyed by the negative chat id, or `"*"`), `groupPolicy` plus
`groupAllowFrom` say which senders are. `groupAllowFrom` falls back to
`allowFrom` when unset. Never put a group chat id in `groupAllowFrom` -- negative
ids belong under `groups`, and non-numeric entries are ignored, each with one
warning in the logs.
`groupPolicy: "disabled"` keeps a new bot out of groups entirely, which is the
right posture until someone decides otherwise.

## 3. Bind the account to the agent

Without this the bot answers as the default agent. The binding must match on
**`accountId`**, not just the channel, or it captures every Telegram account:

`bindings` is a top-level ARRAY, so `site_admin`'s `update_config` cannot write
it -- that action takes an object and merges. Use the runtime tool's root
merge-patch, which replaces the array:

```
runtime({
  action: "config.patch",
  raw: JSON.stringify({ bindings: [
    ...existing,
    {
      agentId: "<agent-id>",
      projectId: "<project-id>",
      match: { channel: "telegram", accountId: "<account-id>" },
    },
  ] }),
  acknowledged_skills_loaded: true,
  baseHash: "<from config.get>",
})
```

`config.patch` is a **root** merge-patch (RFC 7386): there is no `path`
argument, so the value is nested under `bindings` in `raw`. Merge-patch replaces
arrays wholesale, which is what you want here. `baseHash` from `config.get` makes
it compare-and-set, so a concurrent write is rejected rather than silently
overwritten.

**Always set `projectId`.** It decides which Project the bot's conversations are
filed under, and inbound messages carry no Project of their own -- omit it and
they land in the default Project, which is usually not where the agent lives, so
its chats end up listed nowhere the operator thinks to look. Use the agent's own
Project unless the operator says otherwise (`project_current({})`, or
`project_membership` for an agent in several). It is per-binding, so two accounts
pointing at one agent can file separately.

Read the current `bindings` first and re-send the full array with yours
appended -- other routes live there. `agentId` is not validated against the
agent list at load time, so a typo fails silently at runtime: check the id
exists before writing.

## 4. Verify with a real message

Have the operator DM the bot. If `dmPolicy` is `pairing`, approve the code
with `channel_pairing`; with an allowlist, their id must be in `allowFrom`.
A reply from the **right agent** is the test -- ask them who answered, since a
missing or channel-wide binding shows up as the wrong agent replying, not as an
error anywhere.

## The bot's public identity lives at BotFather

The display name, About text and picture Telegram users see are Telegram's, not
Player One's -- setting the agent's name or avatar here changes nothing on Telegram.
Point the operator at BotFather to set them, and raise it at connect time: a new
bot has no picture, and that is the first thing a customer sees.

## Telegram-side settings the operator must do

Some behaviour is not ours to configure -- it lives in BotFather and in the
group itself, and no amount of Player One config substitutes:

- **Privacy Mode is ON by default**, so a bot in a group only sees messages that
  mention it. If it must see everything (`requireMention: false` to be
  meaningful), the operator either turns Group Privacy off in BotFather or makes
  the bot a group admin. **Either way they must then remove and re-add the bot
  in every group** -- Telegram only applies the change on re-join, and skipping
  that step is the usual cause of "the bot ignores the group".
- **Join-groups** can be denied in BotFather if the bot should stay DM-only.

Both live under the bot's **Bot Settings** in BotFather. Name the setting and
let them follow the prompts; `/setprivacy` and `/setjoingroups` still work for
anyone who prefers typing.

## When it does not answer

- **Silent in a group, replies in DM** -- privacy mode, or the bot was never
  removed and re-added after the toggle. Then check `groups` includes that chat
  id and `groupPolicy`/`groupAllowFrom` allow the sender.
- **Answers as the wrong agent** -- the binding is missing or matches the whole
  channel instead of `accountId`.
- **Nothing at all** -- `dmPolicy: "allowlist"` with the operator's id absent,
  or a pairing code never approved. Pairing codes expire after an hour.
- **Commands missing** -- `setMyCommands failed` with `BOT_COMMANDS_TOO_MUCH`
  means too many command entries; reduce them or disable native menus.

## Connecting a sandboxed agent

This is the usual case: a customer-facing bot is why the channel exists. The
binding is the moment it becomes publicly reachable, so treat it as the
handover gate -- run `agent-verify` before it, not after. A test bot with a
narrow `allowFrom` is the right way to try a new agent in public shape.

Taking one off the air (retiring it, or switching it into diagnostic mode --
see `agent-manage-sandboxed`) is this in reverse: remove the binding first so
customers stop reaching it, then disable or remove the account. An unbound
account fails closed, which is the safe direction.

## Related skills

- `config-channels` -- the `channels.telegram.*` schema and token rules.
- `config-bindings` -- routing rules, `match` shapes and the silent-failure modes.
- `channel-telegram` -- how to behave once connected (inline buttons, formatting).
- `agent-manage-sandboxed` -- connecting and disconnecting a jailed agent's channels.
- `comms-router` -- picks the right channel skill in the first place.
