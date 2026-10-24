---
name: cloud-drive-app-dropbox
parent: cloud-drives
description: "Creating the user's own Dropbox app for Workspaces folder sync, page by page in the Dropbox App Console: Scoped access with Full Dropbox, the redirect URI, the five permissions, the app key and secret, development status and its user limit, and Dropbox Business team folders."
tier: deferred
tags: [dropbox, dropbox app, app console, app key, app secret, redirect uri, scoped access, full dropbox, permissions, team space]
metadata:
  player-one:
    emoji: "📦"
disable-model-invocation: true
---

# Dropbox app for folder sync

The user creates one Dropbox app for this Player One instance, owned by their own Dropbox account. Folder sync then signs in through it. The console lives at the `consoleUrl` from `connections requirements` (adapter `dropbox`). Give one page at a time and wait for the user to say they are done; if they get lost, ask for a cropped screenshot without the app secret in it.

1. **Create app.** Choose **Scoped access**, then **Full Dropbox**. An **App folder** app sees only its own folder, so the user's existing folders could not be synced. The name must be unique across Dropbox; suggest `Player One <organisation> <instance>`.
2. **Settings tab.** Under **OAuth 2**, **Redirect URIs**, paste the `callbackUrl` from `requirements` exactly and select **Add**. The **App key** on the same tab is the client ID the options form asks for. The **App secret** (select **Show**) goes only into the secure credentials form.
3. **Permissions tab.** Tick every permission `requirements` lists (`account_info.read`, `files.metadata.read`, `files.metadata.write`, `files.content.read`, `files.content.write`) and select **Submit** at the foot of the page. Without `account_info.read`, a Dropbox Business member's team folders stay out of reach; Player One pins the team space by itself once it can read the account.
4. **Development users.** A new app is in development status and only its owner can connect it. To connect another Dropbox account, select **Enable additional users** on the Settings tab. Development status allows a limited number of linked users, which covers one instance's accounts; production approval from Dropbox is not needed for that.

Then return to the options and credentials forms in `cloud-drives`.

Dropbox applies a permission change only to new consents: after adding a missing permission, `start` again with the same `connectionRef`. A grant without one of the five fails the connection with `missing_scopes` before anything is stored.
