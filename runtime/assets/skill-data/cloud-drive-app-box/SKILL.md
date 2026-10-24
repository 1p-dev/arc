---
name: cloud-drive-app-box
parent: cloud-drives
description: "Creating the user's own Box Custom App for Workspaces folder sync, page by page in the Box Developer Console: User Authentication (OAuth 2.0), the redirect URI, the read and write application scopes, the client ID and secret, enterprise approval of custom apps, and the 60-day idle expiry."
tier: deferred
tags: [box, box app, custom app, developer console, oauth 2.0, client id, client secret, redirect uri, application scopes, platform apps manager, enterprise approval]
metadata:
  player-one:
    emoji: "🗃️"
disable-model-invocation: true
---

# Box app for folder sync

The user creates one Box Custom App for this Player One instance. Folder sync then signs in through it. The console lives at the `consoleUrl` from `connections requirements` (adapter `box`). Give one page at a time and wait for the user to say they are done; if they get lost, ask for a cropped screenshot without the client secret in it.

1. **Create New App** (or **Create Platform App**), **Custom App**, with authentication method **User Authentication (OAuth 2.0)**. Suggest the name `Player One <organisation> <instance>`.
2. **Configuration tab.**
   - **OAuth 2.0 Credentials**: the **Client ID** is what the options form asks for; the **Client Secret** goes only into the secure credentials form.
   - **OAuth 2.0 Redirect URIs**: add the `callbackUrl` from `requirements` exactly.
   - **Application Scopes**: tick **Read all files and folders stored in Box** and **Write all files and folders stored in Box**.
   - **Save Changes** at the top of the page.
3. **Enterprise approval.** Many Box enterprises block custom apps until an administrator approves them: in the Box Admin Console, **Integrations**, **Platform Apps Manager**, add the app by its client ID and authorise it. Box then refuses consent with a message about the app being disabled or not authorised until that is done.

Then return to the options and credentials forms in `cloud-drives`.

Box reports no granted scopes, so `drive.status` `ready` proves the account can be read, not written: a missing write scope shows up as a permission error on the first sync, fixed by ticking the scope, saving, and `start` again with the same `connectionRef`. A Box connection unused for 60 days lapses and needs the same `start` again.
