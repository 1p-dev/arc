---
name: ui-webhooks
description: "The Webhooks page (/admin/webhooks): every address an outside service posts to, to run an agent turn, send a message, start a flow or answer a one-shot wait, one section per kind, with each one's address to copy, how it checks a caller, its owner and use, a switch and Revoke. Load when the operator asks about a webhook they can see, why one does nothing, or how to turn one off or get rid of it."
tags: [webhooks, webhook, inbound, address, url, post, agent-turns, agent-turn, messages, notify, flow-triggers, flow-trigger, one-shot, internal, consumer, signed, token, secret-address, switch, off, revoke, fired, last-error, expires, communications]
parent: ui-admin
metadata:
  player-one:
    emoji: "🪝"
disable-model-invocation: true
---

# Webhooks (/admin/webhooks)

In the sidebar: Admin → Communications → Webhooks, after Phone lines. The page lists what exists; making a webhook has no form here: the operator asks you, and you make it with the `webhook` tool (the `webhooks` skill covers how). Say "webhook" and "address" to the operator, not endpoint, path or registry, unless they go technical.

Under the header, a line says where every webhook answers (`<public address>/webhooks/<name>`), and when more than one kind exists a choice of **All** or one kind narrows the page to that kind's section. The filter in the page header narrows the rows by name, address, flow or owner, and each section's count then says how many of how many show; a filter that leaves nothing says "No webhooks match".

## The sections

One section per kind the instance has, in this order, each saying what a post to it does:

| Section | The `webhook` tool's kind | A post to it |
|---|---|---|
| **Agent turns** | `agent_turn` (the built-in `wake` is one) | runs a turn for an agent on what was sent |
| **Messages** | `notify` | becomes a message delivered straight to a chat or channel, with no agent turn |
| **Flow triggers** | a flow's `## Trigger` | starts a new run of the flow; the flow owns it |
| **One-shot** | made by a running flow | answers one wait; it stops after one post or when it expires |
| **Internal** | registered by another part of Player One (a consumer) | that part decides how long it lives |

## A row

The webhook's name; **Off** when it is switched off; how it checks a caller: **Signed** (each post carries a signature, the header in its tooltip), **Token** (a token in a header) or **Secret address** (anyone with the address can post, so it must stay private). Then its address with **Copy** and **Open** (a new tab; a GET only answers with a hint), its owner (the flow, the run, the agent or the part of Player One), how many times it has fired and when last, when it was made, when a one-shot expires (highlighted in its last minute), and **Last error** in red when the last delivery failed.

On the right:

- **The switch** (Agent turns and Messages only), named "Accept posts at <name>": off, posts to it are not handled; on again, they are. For one set in config the switch is the way to turn it off, and it stays off through config reloads.
- **Revoke** asks first ("Revoke <name>?" with what revoking that kind does, then **Revoke webhook**). Revoked, the address stops working for good; a one-shot answers Not found (404). To use one again, make a new one. The `webhook` tool's `revoke` action is the same for the ones it made.
- **Owned by its flow** instead of Revoke on a flow trigger: remove the flow to remove it. **Set in config** on one declared in the hooks settings: switch it off here, or remove it from the config.

A right-click on a row offers the same: **On** as a tick, and **Revoke…**.

**Refresh**, in the page header, reads the list again; the page also reads it every 15 seconds.

## States

- "No webhooks yet": nothing exists; offer to make one.
- "Webhooks are switched off on this instance", with the reason: inbound webhooks are off (`hooks.enabled`), so nothing accepts a post; an owner agent can switch them on, as the `webhooks` skill says.
- "Webhooks are not available on this runtime": the runtime has no webhook methods; it needs restarting or updating.
- "Couldn’t load the webhooks" with **Try again**: the read failed. A later read that fails keeps the last list under a note saying so.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Phone lines](/admin/phone-lines)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Phone lines, whose provider posts call events to a webhook of its own -- `/admin/phone-lines`
- Flows, where a flow trigger's flow lives -- `/manage/flows`
- Connections, whose messaging apps hold the chats and channels a message webhook delivers to -- `/admin/connections`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

Coverage is information: you make, list and revoke webhooks with the `webhook` tool; the switch, and revoking the flow engine's own, are the operator's on the page.
