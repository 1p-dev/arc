---
name: ui-phone-lines
description: "The Phone lines page (/admin/phone-lines): every telephone line the agents answer and call from, with its provider, agent and numbers, the webhook URLs to copy into the provider, and recent calls. Load when the operator asks about a phone number, a call or telephony setup."
tags: [phone, telephone, telephony, line, number, numbers, your-numbers, call, calls, callers, number-rules, hang-up, live, live-control, flush-token, webhook, provider, model, test, edit, remove, communications, recipe, phone-line-tool, ended, words, chat-link, open-chat, register, try-again]
parent: ui-admin
metadata:
  player-one:
    emoji: "☎️"
disable-model-invocation: true
---

# Phone lines (/admin/phone-lines)

In the sidebar: Admin → Communications → Phone lines, between Messaging and Webhooks. Three sections: **Phone PIN** at the top, **Lines** below it, and **Calls** at the bottom, each with its count or status. Registering a line has no form on the page: the operator asks you, and the `phone-lines` skill walks you through the `phone_line` tool's `register` action with the provider account and the number. Talk about "your phone line" and "callers", not keys, sessions or recipes, unless the operator goes technical.

## Phone PIN

One install-wide PIN protecting owner tools and main-chat access on phone calls (both inbound calls from the operator's numbers and outbound calls). Kept in the Vault with no agent grants: only the operator can set, change or remove it on this page, and no agent tool can read or set it.

- **Unset:** when any line lists operator numbers and no PIN is set, a warning banner says calls from the operator's numbers will not use owner tools until a PIN is set. The form asks for the PIN twice in masked numeric fields. Rules: 6 to 8 digits; not all one digit, not a straight run like 123456, and not 6 consecutive digits of any operator number.
- **Set:** shows "Phone PIN is set" and when it was last updated, with **Change PIN** (no old PIN required; UI sign-in is the proof) and **Remove PIN** (asks for confirmation first).
- **Locked:** after six wrong tries across calls within an hour, a warning notice shows the time PIN checks unlock; three wrong tries on one call close checks for that call. Each lockout posts an in-app Now notice.

## Lines

One row per registered line. At the top its name, or its id when it has none, with **Ready** or **Needs re-registering** (the line's secrets predate the vault; the runtime refuses such a line everywhere, so remove it and register it again, and the row says so in red), then the provider and "answered by agent <id>". Under it, the line's facts, each with its label:

| Label | What it says |
|---|---|
| Line numbers | the line's own numbers, or "No number recorded" |
| Your numbers | the operator's own numbers: an inbound call from one of them waits in a holding chat with no view of the main chat and runs as non-owner until the phone PIN is confirmed, then joins the main chat with owner authority for that call |
| Callers | where an unbound caller's words go: "One chat per caller, continued on every call" or "A new chat for every call" |
| Number rules | each rule sending one number to the main chat, to a new chat each call, or to one of the agent's chats (only when the line has rules) |
| Key | the masked key prefix |
| Live control | the control actions the line's recipe defines, or that it has none, so the call cannot be driven from the page |
| Flush token | the line's flush token, when it has one |
| Model URL, Webhook URL | the two addresses the provider needs, each with **Copy**: the Model URL is the tenant's `/v1`, the provider's custom-LLM base (providers append `/chat/completions`); the Webhook URL is `/webhooks/<lineId>`, where the provider posts end-of-call events. When the instance has no public address, a **URLs** line says so instead |

The key's value and the webhook secret are vault items, and the page never shows them. **Test**, **Edit** and **Remove** sit at the row's right on a wide screen and under it on a phone.

- **Test** checks the line's plumbing on this instance and lists each check with its verdict: public URL, secrets in the vault, line key active, webhook subscription, webhook callback armed, control recipe complete. It proves nothing about the provider's side; one placed call does. The `phone_line` tool's `test` action is the same check.
- **Edit** opens the settings the runtime changes in place: name, callers' chats, line numbers, operator numbers, number rules, flush token, and the control recipe as JSON. Only the fields that changed are sent. The runtime refuses a number without its country code, a rule naming another agent's chat, an unknown policy or a recipe without its actions, and the dialog shows its words. The key, the webhook secret, the agent and the provider stay; changing those means removing the line and registering it again. The `phone_line` tool's `update` action is the same change.
- **Remove** asks for confirmation, then revokes the key at once (the provider's calls on it stop) and drops the webhook; the number stays with the provider. The `phone_line` tool's `remove` action with `confirm: true` is the same.
- **Refresh**, in the page header, re-reads the lines and the calls. The page also re-reads when the tab regains focus; it never polls, so a line registered from the chat appears on the next return to the tab or on Refresh.

Empty: "No phone lines yet", pointing the operator to ask you. "Couldn’t load the phone lines" with **Try again** means the read failed; a later read that fails keeps the lines under a note saying so. If the page says phone lines are not available here, the runtime predates the feature and needs updating.

## Calls

Every call the lines have taken and made, newest first, fifty at a time; scrolling to the end or **Load more calls** fetches the next page, and the count says "so far" while more remain. A table on a wide screen; on a phone each call stacks in its own row. Each row: when it started (Today, Yesterday, or the date, with the clock), the other party as "Inbound from +44…" or "Outbound to +44…" with the line's name, the length, and how it ended in the same words the chat's ended card uses:

| The row says | It means |
|---|---|
| In progress, with a **Live** badge | the runtime still holds the call |
| The caller hung up | the provider reported the caller ending it |
| The agent hung up | the agent said its end-call phrase |
| You hung up | Hang up was pressed, here or in the chat |
| Ended after a silence | the caller went quiet past the idle limit |
| Ended when the runtime restarted | the runtime came back to a call older than its idle lease |
| Not answered | an outbound call the agent prepared never connected |
| Ended at the time limit | the provider's maximum call length |
| Ended by the provider, with its reason in brackets when it gave one | the provider ended it for a reason of its own |
| Ended here; the provider refused to hang up | our side closed the chat but the provider kept the line up |
| Joined the main chat after PIN check | an unconfirmed holding-chat call confirmed the phone PIN and moved into the main chat |
| Not ended yet | the row is open but the runtime no longer holds the call |

**Open chat** opens the chat the call landed in, where the started and ended markers and the caller's words are. **Hang up** on a live row ends the call through the line's recipe, the same as the button above the chat's composer; the `phone_line` tool's `control` action with `end` does it from a chat that holds the live call.

Empty: "No calls yet". "Couldn’t load the calls" with **Try again** means the read failed. There is no tool that lists calls; the page and each call's chat are the record.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Messaging](/admin/connections)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connections, with the messaging and email apps -- `/admin/connections`
- Vault, where a line's key and webhook secret live as items -- `/admin/vault/items`
- Alerts, how the platform reaches the operator -- `/admin/alerts`
- Webhooks, every address outside services post to, a line's own among them -- `/admin/webhooks`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

Coverage is partial: you register, test, change and remove lines with the `phone_line` tool, and end a live call with its `control` action; setting, changing or removing the phone PIN, copying a URL into the provider, and reading the calls log are the operator's, on the page.
