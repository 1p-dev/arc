---
name: ui-connections
description: "The Connections page (/admin/connections): the accounts and apps agents can reach, each with its state, and where they are connected, reconnected and disconnected. Load when the operator is on the page or asks what is connected, or to connect or remove Google, Microsoft, Dropbox, OneDrive or Box."
tags: [connections, connect, disconnect, reconnect, accounts, google, microsoft, dropbox, onedrive, box, storage, sign-in, terms]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F50C"
disable-model-invocation: true
---

# Connections (/admin/connections)

In the sidebar: Admin → Communications → Connections. One row per thing this installation can connect, grouped as Accounts, Storage and Messaging apps, each saying what it gives, who is signed in, and its terms.

## Acting on this page

- **Read what is connected.** The `connections` tool's `list` action gives the same answer as the page, without secrets, as your project may see it. Lead with what is wrong or missing, since the operator can see the rows.
- **Connect one.** The operator can do it here, with **Connect**, or you can take them through it. The steps are the same either way, and the secret goes into their browser field, never the chat. Only the main agent runs the setup through the `connections` tool; any other agent sends the operator to this page.
- **Reconnect** signs in again with the app already stored, for a sign-in that expired or a wider set of permissions.
- **Disconnect** removes the connection, and anything using it stops working until it is connected again. Say so before you do it.
- **Messaging apps** are a section of this page, what was the Messaging page: Telegram, Discord and Slack connect here with a token form, the rest with the assistant, and each card has test, inbound routing and disconnect; load `ui-messaging` for them. Under a set-up app, the operator approves who is waiting to message its bot and removes who may; an account whose DM policy is `allowlist` shows the senders its settings list, with no Remove.

## The boundary (partial coverage)

The secret and the sign-in are the operator's, in their browser. You can read the state and prepare everything around them.

## When Connect is off

The page says "Signing in needs a public https address" when this installation has no public https address for a provider to send the operator back to. Nothing on the page can fix that. Messaging apps do not need it.

## Related places

- Phone lines -- `/admin/phone-lines`
- Accounts, for AI services and models -- `/admin/accounts`
- Vault, where the secrets live -- reach it through the `web-ui-pages` skill

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `connect-credentials-router` skill -- which connection path fits which service.
- The `email-connect` skill -- personal inboxes and send-only email services.
