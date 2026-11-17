---
name: config-bindings
description: "Writing bindings[], the routing rules that map incoming traffic (channel plus optional peer, account, guild, team or roles) to one agent id. Also covers ACP-typed bindings for persistent conversation ownership and delivery bindings, which pin one chat's outbound destination and route matching inbound senders back into it. Read before adding an agent to a chat, changing default-agent routing, or troubleshooting why the wrong agent answered."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F500"
disable-model-invocation: true
---

# `bindings[]` -- routing rules

`bindings` is a top-level array of binding objects. Three types:

- `type: "route"` (default if omitted) -- normal channel routing.
- `type: "acp"` -- persistent ACP conversation binding (currently Discord, Telegram, Feishu only).
- `type: "delivery"` -- pins one chat's outbound destination and links it both ways: `{ type: "delivery", sessionKey, destination: { channel, accountId?, to, threadId? }, comment? }`. A matching inbound sender lands back in the bound chat instead of forking a fresh per-sender one. A config write that drops a delivery binding does not unlink: legacy continuity puts the sender back in the main chat while its last reply route still names them and they have no chat of their own. Unlink with `1p agents unpin-delivery` or the `gateway` tool's `delivery.unpin` action (`config-session-commands`, "Where direct messages land"). Outbound precedence: an explicit target, then the channel the turn arrived on, then the binding, then the session's own fields. The destination is taken whole or not at all, and two delivery bindings for one session resolve to nothing. Note it carries NO `agentId` and NO `match` -- never assume every binding names an agent.

Both shapes are `.strict()`.

## Route binding

```jsonc
{
  "type": "route",          // optional; omit to default to "route"
  "agentId": "main",        // REQUIRED; must exist in agents.list[]
  "projectId": "...",       // optional; Project that sessions from this route are filed under
  "comment": "...",         // optional
  "match": {
    "channel": "telegram",  // REQUIRED; the channel/provider key
    "accountId": "acc1",    // optional; for multi-account channels
    "peer": {               // optional; pin to one conversation
      "kind": "direct",     // "direct" | "group" | "channel" | "dm" (deprecated alias for direct)
      "id": "555000123"     // exact channel-native id
    },
    "guildId": "...",       // optional; Discord guild constraint
    "teamId": "...",        // optional; provider-scoped team/workspace
    "roles": ["admin"]      // optional; role filter
  }
}
```

## ACP binding

```jsonc
{
  "type": "acp",            // REQUIRED literal
  "agentId": "...",
  "comment": "...",
  "match": {
    "channel": "telegram",  // must be one of: "discord", "telegram", "feishu"
    "peer": {
      "kind": "group",
      "id": "-1001234567890:topic:42"   // Telegram requires canonical topic id
    }
  },
  "acp": {                  // optional ACP-specific overrides
    "mode": "persistent",   // "persistent" | "oneshot"
    "label": "Engineering ACP",
    "cwd": "/abs/path",
    "backend": "acpx"
  }
}
```

### ACP-specific refinements (validated by zod)

1. **Peer id required.** `match.peer.id` must be non-empty.
2. **Channel allowlist.** Only `discord`, `telegram`, `feishu` are accepted. Other channels fail load.
3. **Telegram topic id format.** `peer.id` must match `-1001234567890:topic:42` exactly. Bare chat ids do not work.
4. **Feishu peer id formats.**
   - Direct: any id not starting with `oc_` or `on_`.
   - Group: `oc_<group>:topic:<root>` optionally with `:sender:ou_<sender>`.

These checks happen at config load. A bad id fails the runtime start.

## `projectId` decides where the conversations end up

An inbound channel message carries no Project of its own. Without `projectId`
on the binding, the session it creates falls back to the default Project --
rarely where a customer-facing agent belongs, so its chats appear under neither
the agent's Project nor anywhere the operator looks.

Set it whenever you write a route for an agent that is not in the default
Project. It is stamped once, on the session's first inbound message, and only
when that session has no Project yet, so an operator who later moves a chat
keeps that decision. Being per-binding, two accounts routed to one agent can
file into different Projects.

Omitting it stays valid: the field is optional precisely so every binding
written before it existed keeps loading, and a bindings block that fails
validation can stop the runtime starting.

## The unspoken rule: `agentId` must exist

`bindings[].agentId` is validated as a string, **not** cross-checked against `agents.list[].id` at load time. If the id is wrong:

- The binding loads successfully.
- At runtime, the matching message hits a non-existent agent and silently does nothing (or falls through to the default agent in some configurations).

**Before writing a binding, confirm the agent id is in `agents.list[]`.** If you just created the agent in the same change, batch the writes together so neither half is observable in isolation.

## Order matters

Bindings are evaluated top-to-bottom. The first match wins. Put narrow matches (specific peer) before broad matches (whole channel). Catch-all bindings go last.

## Common writes

### Pin one Telegram chat to a specific agent

`bindings` is a top-level ARRAY. **`site_admin`'s `update_config` cannot write
it** -- that action takes an object (`Record<string, any>`) and merges into the
existing value, so passing an array fails validation. Use the `gateway` tool's
root merge-patch, which replaces the array wholesale. It is a ROOT patch (RFC
7386) with **no `path` argument**, so nest the value under `bindings` in `raw`;
pass `baseHash` from `config.get` so a concurrent write is rejected rather than
silently overwritten. Read the current value
first, prepend the narrower binding, then write the full array back, every existing binding included (each `type: "delivery"` binding too):

```
gateway({
  action: "config.patch",
  raw: JSON.stringify({ bindings: [
    { type: "route", agentId: "designer", match: { channel: "telegram", peer: { kind: "direct", id: "555000123" } } },
    ...existing  // every binding config.get returned, each type: "delivery" one included
  ] }),
  acknowledged_skills_loaded: true,
  baseHash: "<from config.get>",
})
```

Note the narrower binding comes first.

### Add an ACP binding for a Discord channel

```
gateway({
  action: "config.patch",
  raw: JSON.stringify({ bindings: [
    ...existing,  // every binding config.get returned, each type: "delivery" one included
    { type: "acp", agentId: "coder", acp: { mode: "persistent", backend: "acpx" }, match: { channel: "discord", guildId: "123", peer: { kind: "channel", id: "456" } } }
  ] }),
  acknowledged_skills_loaded: true,
  baseHash: "<from config.get>",
})
```

Don't forget `acp.backend` -- it must match a registered backend, or fall back to the global `acp.backend`.

## Restart impact

Hot-reload friendly. New bindings take effect immediately for subsequent inbound messages.

## Failure modes

- **Telegram topic id without `:topic:` suffix.** ACP binding load fails.
- **Bare chat id in a Feishu ACP binding.** Load fails with the Feishu peer-id refinement.
- **`channel`** mismatched casing -- the schema lowercases for the ACP refinement, but for `type: "route"` casing must match the channel registration. Use the canonical lowercase id.
- **Missing `agentId` in `agents.list[]`.** Validates fine. Runtime silently drops. Always verify the agent id exists.
- **Forgetting `accountId` for multi-account channels.** A binding without `accountId` matches every account on that channel. Add `accountId` for per-identity scoping.
- **Renaming a channel account id.** The account id is a segment of the session key (`agent:<agent>:<channel>:<account>:direct:<peer>`), so a new id gives every conversation on that account a new key and the old chats stop being what inbound traffic resolves to. A `type: "delivery"` binding is the explicit relink, and it only works while the old session still exists. Warn the operator before the rename, not after.
