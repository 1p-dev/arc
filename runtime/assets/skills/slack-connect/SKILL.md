---
name: slack-connect
description: "Guides Slack workspace connection, reconnection and repair in Player One. Use when the operator asks to connect or set up Slack, create the Slack app, update its manifest or scopes, rotate its tokens, fix missing_scope or not_in_channel, or asks whether Slack setup needs a runtime restart."
tier: deferred
tags: [slack, connect, setup, manifest, socket-mode, token, permissions, troubleshooting]
metadata: { "player-one": { "summary": "Connecting, setting up, reconnecting or repairing Slack for Player One: creating the Slack app from the generated manifest, capturing the bot and app tokens securely, updating the manifest, scopes or tokens, inbound DM policy and pairing, binding the workspace to the agent that should answer, turning on buttons and agent names. Fixes missing_scope, not_in_channel, invalid_auth and DMs that get no reply. Setup and repair only; sending and reading Slack messages is `slack`.", "emoji": "🔌" } }
disable-model-invocation: true
---

# Connect Slack

Player One's standard Slack connection uses Socket Mode and a workspace app created from Player One's generated manifest. Use the guided Slack connection on [Messaging](/admin/channels); do not ask the operator to paste tokens into chat or hand-build the app.

## Link every Slack step

Every operator-facing setup, update, token rotation or repair instruction must put a labelled Markdown link beside the relevant Slack action. Use [Create a Slack app](https://api.slack.com/apps?new_app=1) for a new app and [Your Slack apps](https://api.slack.com/apps) when the app is not yet known. Link [Slack's app manifest guide](https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests/) when explaining manifest creation or replacement.

Once the app's non-secret `A...` App ID is known, substitute it into these routes and give the operator the exact app-specific link. Slack shows the App ID on **Basic Information** and in the app-settings URL:

- **Basic Information:** `https://api.slack.com/apps/{APP_ID}/general`
- **App Manifest:** `https://api.slack.com/apps/{APP_ID}/manifest`
- **OAuth & Permissions:** `https://api.slack.com/apps/{APP_ID}/oauth`

Use the actual App ID in operator-facing links. If it is unavailable, link [Your Slack apps](https://api.slack.com/apps) and tell the operator which app page to select. Do not emit a placeholder as a clickable link, a bare URL or an unlinked Slack page name.

## Create the app

Slack may offer **AI agent**, **Starter app**, **From a manifest** and **Blank app**.

Choose **From a manifest**. Player One supplies the complete JSON. The AI agent and Starter app templates create code Player One does not use; Blank app means recreating the manifest manually.

1. Open [Create a Slack app](https://api.slack.com/apps?new_app=1), choose **From a manifest**, choose **JSON**, and paste the exact manifest below. At the bottom of the same modal, open **Workspace** and select the Slack workspace where the app will be created and installed. This is a workspace, not a channel or project, and Slack does not let you change it later. Check it carefully, then select **Next**.
2. Review the configuration, select **Create and Install**, then complete Slack's workspace approval screen.
3. After selecting **Allow**, wait for Slack to show **Player One is ready!** Expand the single **Your app credentials** section at the top of the modal, then reveal or copy both rows: **Bot token** begins `xoxb-`, and **App token** begins `xapp-`. The current flow creates the App token automatically with `connections:write`; do not create a duplicate.
4. Capture both values with the secure form below. Never ask the operator to paste either token into chat.
5. Pause and ask the operator to confirm only that the `xapp-` App token exists, has `connections:write`, and has been saved securely. Do not continue until they confirm this step is complete.
6. Select **Go to App Settings** at the bottom of the ready modal; Slack opens the settings in a new tab. Read the non-secret `A...` App ID from the settings URL or **Basic Information**, then use it to provide the exact app-specific links above. If Slack returns to the app list instead, open [Your Slack apps](https://api.slack.com/apps) and select the new Player One app. Do not assume the operator is already on the settings page.
7. Only if Slack did not create the `xapp-` token, or it lacks `connections:write`, give the app-specific **Basic Information** link. Tell the operator to open it, scroll to **App-Level Tokens**, and select **Generate Token and Scopes**. Enter `Player One Socket Mode` as the token name, select **Add Scope**, choose `connections:write`, select **Generate**, capture the new `xapp-` value securely, then select **Done**. Ask for the same non-secret confirmation before continuing.

If the ready modal has been closed, use the regular App Settings routes. For `xapp-`, give the app-specific **Basic Information** link and tell the operator to scroll to **App-Level Tokens**; reuse the listed token when it has `connections:write`, otherwise generate one with the exact fallback above. For `xoxb-`, give the app-specific **OAuth & Permissions** link and tell the operator to copy **Bot User OAuth Token** from **OAuth Tokens for Your Workspace**. Leave Slack-issued token rotation off.

```json
{
  "display_information": {
    "name": "Player One",
    "description": "Slack connector for Player One"
  },
  "features": {
    "bot_user": {
      "display_name": "Player One",
      "always_online": false
    },
    "app_home": {
      "messages_tab_enabled": true,
      "messages_tab_read_only_enabled": false
    },
    "slash_commands": [
      {
        "command": "/player-one",
        "description": "Send a message to Player One",
        "should_escape": false
      }
    ]
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "chat:write",
        "chat:write.customize",
        "channels:history",
        "channels:read",
        "groups:history",
        "groups:read",
        "im:history",
        "im:read",
        "im:write",
        "mpim:history",
        "mpim:read",
        "mpim:write",
        "users:read",
        "app_mentions:read",
        "reactions:read",
        "reactions:write",
        "pins:read",
        "pins:write",
        "emoji:read",
        "commands",
        "files:read",
        "files:write"
      ]
    }
  },
  "settings": {
    "socket_mode_enabled": true,
    "interactivity": {
      "is_enabled": true
    },
    "token_rotation_enabled": false,
    "event_subscriptions": {
      "bot_events": [
        "app_mention",
        "channel_created",
        "channel_id_changed",
        "channel_rename",
        "message.channels",
        "message.groups",
        "message.im",
        "message.mpim",
        "reaction_added",
        "reaction_removed",
        "member_joined_channel",
        "member_left_channel",
        "pin_added",
        "pin_removed"
      ]
    }
  }
}
```

The `xoxb-` value is the workspace-installed **Bot User OAuth Token** used for Slack API calls. The `xapp-` value is the app-level **Socket Mode token** with `connections:write`, used to open the WebSocket. The current manifest flow creates this app-level token automatically; generate one manually only when the automatic credential is missing or has the wrong scope. Both tokens must belong to the same Slack app and intended workspace. Player One does not use Agent View, the Slack AI-agent template, `assistant:write`, or a Slack CLI project.

## Capture and save both tokens

Never accept either token in plaintext chat. If the operator pastes one into chat, do not use or repeat it. Give the app-specific **Basic Information** link to revoke and replace an exposed `xapp-` token, or the app-specific **OAuth & Permissions** link to reinstall or replace an exposed `xoxb-` token, then show this two-field secure form as a card, adapted from the `fields` recipe: `ui_show` with these arguments as they are. For a named Slack account, replace `default` in the persistence names with its stable account ID.

```json
{
  "title": "Connect Slack",
  "components": [
    {"id": "root", "component": "FormFlow", "title": "Connect Slack",
     "description": "Paste both values from the same Slack app. They go directly from your browser to Player One's encrypted vault and are never shown to the assistant.",
     "children": ["bot_token", "app_token"], "submitLabel": "Save Slack tokens", "allowSkip": true, "action": {"event": {"name": "submit"}}},
    {"id": "bot_token", "component": "VaultField", "label": "Bot User OAuth Token (xoxb-)",
     "description": "From OAuth & Permissions after installing the app to the intended workspace. It starts with xoxb-.",
     "required": true, "disablePasswordManager": true, "value": {"path": "/__vault/bot_token"},
     "persist": {
       "name": "player-one-slack-default-bot-token",
       "title": "Player One Slack bot token",
       "description": "Workspace bot credential used by Player One's default Slack connection.",
       "kind": "api-key",
       "tags": ["player-one", "slack", "channel", "bot"],
       "aliases": ["Slack xoxb token", "Slack bot token"],
       "default": true
     }},
    {"id": "app_token", "component": "VaultField", "label": "Socket Mode app token (xapp-)",
     "description": "From the post-install credentials. If absent, use Basic Information → App-Level Tokens. It starts with xapp- and has connections:write.",
     "required": true, "disablePasswordManager": true, "value": {"path": "/__vault/app_token"},
     "persist": {
       "name": "player-one-slack-default-app-token",
       "title": "Player One Slack Socket Mode token",
       "description": "App-level Socket Mode credential used by Player One's default Slack connection.",
       "kind": "api-key",
       "tags": ["player-one", "slack", "channel", "socket-mode"],
       "aliases": ["Slack xapp token", "Slack app token"],
       "default": true
     }}
  ],
  "finalActions": ["submit"]
}
```

Show that card and stop the turn. The answer carries `__vault/bot_token` and `__vault/app_token`, each a native reference to an item kept in the vault. If either is absent (the operator skipped), do not write config; present the form again.

Read the current `channels` section with `site_admin(action="get_config", section="channels")`, then write the two returned native references with `site_admin(action="update_config", section="channels", updates={slack: ...})`. For a new default connection, the `slack` value is:

```json
{
  "enabled": true,
  "mode": "socket",
  "botToken": { "source": "vault", "provider": "player-one", "id": "<persisted bot item id>" },
  "appToken": { "source": "vault", "provider": "player-one", "id": "<persisted app item id>" }
}
```

Substitute the returned structured references, never plaintext or invented IDs. When Slack config already exists, preserve the complete current `channels.slack` object and replace only `enabled`, `mode`, `botToken` and `appToken`; `site_admin` refuses an accidental partial nested-map replacement. For a named account, preserve the complete `accounts` record and put the two references under `channels.slack.accounts.<accountId>` instead of overwriting the default account.

## Choose inbound DM access

A live socket and a successful outbound DM prove only the connection and send path. Outbound sends do not check the inbound DM policy. On a new connection, inbound DMs are enabled but `dmPolicy` defaults to `pairing`.

Make the policy explicit before declaring DMs ready:

- `pairing` is the safe default. Ask the operator to send the app a normal DM without an `@mention` and give you the pairing code shown in Slack. If `channel_pairing` is not attached, call `tools_load({ tools: ["channel_pairing"] })` once and call the tool as soon as the loader attaches it. Call `channel_pairing(action="list", channel="slack")` first; include `accountId` for a named account. Verify that the pending request's channel, account, sender and code match the operator and workspace you expect, then approve that exact code with `channel_pairing(action="approve", channel="slack", code="<code>")` and the same `accountId`. If the native tool genuinely cannot be loaded, report and record it as a product/tooling failure for escalation, then complete the approval yourself through `exec` with `1p pairing approve slack <code>`; for a named account, use `1p pairing approve --account <accountId> slack <code>`. The operator has no terminal access, so the agent runs this fallback itself. Approval does not replay the blocked DM or notify the sender, so ask the operator to send a new DM afterwards.
- `allowlist` admits only configured senders. Ask for a stable Slack member ID or resolve an operator-confirmed name to its `U...` ID. Never guess from a display name. Merge the fields below into the complete account config. An empty list is invalid.
- Use `open` or `disabled` only when the operator explicitly asks. `open` requires `allowFrom: ["*"]` as an acknowledgement of the wider policy.

```json
{
  "dmPolicy": "allowlist",
  "allowFrom": ["<stable Slack U... member ID>"]
}
```

Do not write the placeholder. For a named account, place these fields under `channels.slack.accounts.<accountId>`. Pairing approvals do not widen an explicit allowlist.

## Update an existing app

Open the app-specific **App Manifest** link, replace the existing manifest with the current JSON above, then save it. Reinstall the app from the app-specific **OAuth & Permissions** link so Slack grants the new events and scopes. Capture the current `xoxb-` token again with the secure form if Slack presents a replacement.

An app made from an older manifest has Interactivity off and lacks `chat:write.customize`; replacing the manifest and reinstalling fixes both (see the next section).

Do this after Player One changes its generated manifest. Saving JSON alone does not grant new scopes to an existing installation.

## Buttons and agent names

Two things the operator sees in Slack depend on the app and on one Player One setting.

**Buttons.** Operator questions with choices, command approvals (Once, Always, No) and agents' own buttons render as Slack buttons only when both are on:

- In Player One, `channels.slack.capabilities.interactiveReplies: true`; for a named account, `channels.slack.accounts.<accountId>.capabilities.interactiveReplies`. Write it with `site_admin(action="update_config", section="channels", ...)`, preserving the complete `channels.slack` object. It hot-reloads the Slack channel. Off, buttons go out as plain text.
- In the Slack app, **Interactivity & Shortcuts** turned on (the manifest's `settings.interactivity.is_enabled`). In Socket Mode no Request URL is needed: presses arrive over the socket. In HTTP mode the Request URL is the same as the Event Subscriptions URL. Off, the buttons show but a press never reaches Player One.

A press on an operator question or an approval answers only that one, and only from the operator's own direct message with the app (the `user_id` in their alert settings).

**Agent names.** Messages show under the agent's name only when the app has the `chat:write.customize` bot scope; without it every message shows as the app. The agent's avatar also needs the instance's public https address (`PLAYER_ONE_PUBLIC_URL`), from which Slack fetches it; without one Slack shows the app's icon. Operator questions and approvals are posted as the app by design. Adding a scope needs a reinstall from the app-specific **OAuth & Permissions** link. Until it is fixed, the Slack account on [Messaging](/admin/channels) carries a notice saying so, which clears after the next message Slack posts under an agent's name.

## Access policy

- Prefer Slack user and channel IDs. Player One can resolve names during setup, but durable allowlists should end with stable `U...` and `C...` IDs.
- Treat DM access as `dmPolicy` plus `allowFrom`. Do not use `groupPolicy` or the `channels` map to configure one-to-one DMs.
- Keep workspace channels allowlisted and mention-gated by default. Add the app to each private channel it must read.
- Group DMs are separate from workspace channels and one-to-one DMs. They are disabled by default and use `dm.groupEnabled` plus optional `dm.groupChannels`.
- One-to-one and group DMs never require an `@mention`; `requireMention` applies only to workspace channels.

## Decide which agent answers, and where its chats file

Connecting the workspace only teaches Player One how to talk to Slack. Without a
binding, every inbound message goes to the **default agent**, so a workspace
connected for one particular agent is answered by another.

The binding also carries `projectId`, which decides the Project the resulting
conversations are filed under. Inbound messages carry no Project of their own,
so omitting it files them under Default -- usually not where the agent lives,
and the operator then finds an agent that looks like it has never been used.
Set both whenever the agent is not the default one in the default Project.

Load `config-bindings` for the `match` shapes and the silent-failure modes;
`telegram-connect` has the same write worked through end to end. Bind on the
`accountId` for a named account, or one binding captures every Slack account.

## Going live

Saving Slack credentials or policy hot-reloads the Slack channel through the channel manager. It must not restart the whole runtime. Do not call `gateway restart` after a normal connect, reconnect or token change.

Refresh Slack status, then ask the operator to send a normal inbound DM and verify that Player One replies after pairing or allowlist admission. No mention is needed. Test workspace channels separately with an `@mention` in an allowed channel. Do not count a Player One-initiated outbound DM as an inbound-policy test. Once connected, load the `slack` skill for message actions.

## Repair guide

| Symptom | Repair |
| --- | --- |
| `missing_scope` | Open the app-specific **App Manifest** link, replace it with Player One's current JSON and save it. Use the app-specific **OAuth & Permissions** link to reinstall, then run Slack setup in Player One again so the stopped channel reconnects. Do not retry the same call in a loop. |
| `not_in_channel` | Invite the Slack app to that channel. |
| `invalid_auth`, `not_authed` or token mismatch | Use the app-specific **Basic Information** and **OAuth & Permissions** links to confirm the `xapp-` and `xoxb-` tokens came from the same app and workspace, then replace them in Player One. |
| App token rejected | Use the app-specific **Basic Information** link to regenerate an app-level token with `connections:write`. |
| New scopes do not work | Use the app-specific **OAuth & Permissions** link to reinstall the app; changing the manifest does not update an existing installation by itself. |
| Channel name does not resolve | Use the stable `C...` channel ID and confirm the app can see that channel. |
| Outbound DM works but inbound DM gets no reply | Check `dmPolicy`. Complete the pending pairing, or use `allowlist` with the sender's stable `U...` ID. Do not change `groupPolicy`. |
| Slack stays disabled after a token change | Refresh status and report the exact account error. Do not restart the runtime as a routine repair. |
| Buttons arrive as plain text | Set `channels.slack.capabilities.interactiveReplies` to `true` (per account under `accounts.<accountId>`). |
| Buttons show, but pressing one does nothing or Slack shows a warning | Turn on **Interactivity & Shortcuts** in the app: replace the manifest with the current JSON from the app-specific **App Manifest** link. |
| Every message shows as the app, never the agent | Add `chat:write.customize`: replace the manifest, then reinstall from the app-specific **OAuth & Permissions** link. |

## Advanced HTTP mode

Player One's runtime also supports manual HTTP Events API mode with a bot token, signing secret, unique webhook path and public HTTPS endpoint. The guided setup does not configure it. Treat HTTP mode as deployment-dependent advanced setup, not an alternative step in the normal Socket Mode wizard.

The generated manifest reserves `/player-one`, but Player One's dedicated Slack slash-command handler is off by default. Only promise that command after `channels.slack.slashCommand.enabled` has been deliberately enabled.
