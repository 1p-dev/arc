---
name: google-workspace
description: "Router for acting through the operator's connected Google account with the gws CLI or connections request: Gmail read, search, labels, filters and triage, Calendar events, agenda and free/busy, Drive files, folders, sharing and upload, Docs, Sheets (read, append rows), Slides, Forms, Keep, Tasks, Chat, Meet, Google contacts, YouTube (read-only subscriptions, playlists and channels), and Workspace admin (users, groups, audit logs, Apps Script, Classroom, Vault). Also guides connecting Google (consent screen, APIs) and Google Drive folder sync from this chat. A plain email send is email-send; notifying the operator is communication."
metadata:
  {"player-one": {"emoji": "🏢", "always": true}}
disable-model-invocation: true
---

# Google Workspace Skills

This is a router skill. When the user's request involves Google Workspace, find the right service skill below and load it with `skills_load skill="<gws-name>"`. Always `skills_load skill="gws-shared"` first for authentication, global flags, and security rules.

First principle: a completed connection does not sign a bare shell process into Google. Every direct `gws` schema or API command passes the same stable `connectionRef` to `exec`; Arc derives and closes the protected runtime internally as `gws-shared` specifies.

> **IMPORTANT:** Use `skills_load` (by name) for every GWS child below. Do NOT pass the `~/.1p/skill-data/...` path to the file-reading tool -- the GWS skills live in hidden `skill-data/` and have accumulated `NOTES.md` lessons that only `skills_load` attaches. Reading the path directly returns a stale, partial skill.

## Before routing here

**1. Is this actually a Google Workspace job?**
"Send me an email", "notify me" or "remind me" normally means the platform's own email or notification path. Use `email-connect`, `communication` or `operator_message`. Continue here when the operator explicitly wants to act through a Google Workspace account they have connected, including Gmail, Drive, Docs, Sheets, Calendar or Admin.

**2. Is `gws` available and Workspace connected?** Check connection metadata first as described in `gws-shared`. If connected, install `gws` only when an API operation is needed, with the static release `gws-shared` gives: the npm package's binary does not run on this image.

- Installing `gws` on demand is correct because the tools area persists. Do not install `gcloud` or run interactive Google authentication on the instance.
- Check connection through Vault metadata as described in `gws-shared`, not with `gws auth status`. If there is no connected Google Workspace item, use the guided setup below in the same chat.
- Every schema and API call passes the exact stable Arc `connectionRef` described in `gws-shared`. Never pass a credential file, token or binding ID to `gws`.

## Guided setup from this chat

There is no separate Arc settings page for this flow. The agent guides the person doing the Google steps, they use Google's own Cloud and consent screens, and the trusted runtime handles OAuth and returns the result to this exact chat.

New guided connections currently support Calendar, Docs, Drive API access, Gmail, Sheets, Slides, Tasks and YouTube (read-only), plus the optional Workspace admin service described below. The Workspaces **Add Google Drive** action reuses the same Drive read/write connection for folder sync; it does not start a second OAuth flow or store another Google account. For another Google service, do not invent scopes or fall back to `gcloud`; explain that the guided adapter does not yet cover it.

### Workspaces Add Google Drive handoff

When a typed system notice says the setup came from `workspace-add-drive`, the operator has already clicked a tile which clearly states that folder sync uses Drive read/write access. Treat that click as their explicit Drive and read/write choice. Do not repeat the service and access questions unless they ask to change the choice.

Use the normal guided setup below, expanding the same stable connection when one exists. Ensure the Google Drive API is enabled, complete or expand consent for Drive read/write, and verify a small Drive read. Then tell the operator to return to Workspaces, choose **Connect storage**, and click **Connect to Google Drive** again. The second click performs the folder connection and opens the existing folder picker. Never start the legacy rclone OAuth flow or ask them for a separate Google client for folder sync.

### Ask before setup

Whose account it is decides the route, before any form or question. Someone who wants their Gmail or Google account connected, even if "Gmail" is all they said, means their own, unless they say it is for an organisation or several people: take Personal mode under *Two routes* below and show its offer now, first and alone. Once they have chosen, ask in plain words only what they have not said, then call `requirements` with those answers. Read and send is Gmail with read and write access, and `gmailMailbox: true` too when they want Arc to read their inbox. Ask each thing once: a choice they left off in the form is their answer unless they raise it.

The form is for an organisation's administrator, for several people or Arc instances, and, once the offer is answered, for someone choosing among several services. For it, call `connections` with `action:"catalogue"` and `adapter:"google-workspace"`. Show the returned setup step whose stage is `options` with `ui_show`, passing the step's `card` as it is (its `title`, `components`, `data` and `finalActions`), without rebuilding its fields. It collects who can perform the Google Cloud setup, whether this is for one or several Arc instances, the selected services and the access level in one consistent form. It has no Gmail switches: when Gmail is picked with read and write, ask once in plain words whether Arc should also read their inbox (this gives it full access, deleting included), unless they have already said. Ask about Gmail filters and the vacation reply only when their request is about those. Stop after `ui_show` and use its answers on the next turn.

Then call `connections` with `action:"requirements"`, `adapter:"google-workspace"`, and the returned `services` and `access` inside `options`, adding `gmailMailbox` and `gmailSettings` from their answers. The administrator and instance-scope answers guide the handoff below; the runtime ignores them when deriving scopes.

Tell the user they can start with only what they need and add services later. Never select every service by default. If the original request clearly needs one service, suggest it while still asking for confirmation. Docs, Sheets and Slides can work from a link or resource ID without Drive; also select Drive when the user wants Arc to find those files by name or browse folders.

Explain that read/write lets Arc carry out actions the user requests, such as creating calendar events, sending mail or editing files, while read-only prevents those changes. The chosen access level applies to every service in this connection request. Recommend read/write for most people, but never choose it silently or infer the answer from the original task. Wait for the user's explicit choice and pass `readwrite` or `readonly` unchanged to both `requirements` and `start`.

**Gmail settings: filters and vacation reply** is a separate opt-in. Gmail read/write covers reading, labelling, archiving and sending mail, but Google keeps creating or changing filters and the vacation reply behind its own permission, which this option adds. It needs Gmail with read/write access, and filters can archive, delete or relabel incoming mail, so it stays off unless the user turns it on; suggest it only when they want Arc to manage filters or the vacation reply. Forwarding, delegates and send-as aliases are outside it. Pass their answer as `gmailSettings` (`true` when turned on; leave it out or pass `false` otherwise) to both `requirements` and `start`. If `requirements` says Gmail settings needs Gmail selected with read and write access, ask the user to add Gmail with read/write or leave Gmail settings off.

**YouTube (read-only)** requests only `https://www.googleapis.com/auth/youtube.readonly`, even when the connection's access level is read/write. It lets Arc view the connected account's channels, subscriptions, playlists and playlist items, and never creates, edits or deletes YouTube content. The installed `gws` CLI (0.22.5) does not support the YouTube Data API and refuses `gws youtube ...` with "Unknown service"; agents read YouTube through the `connections` tool instead (`action:"request"` or `action:"use"` with `capability:"youtube"`, `access:"readonly"`, on `youtube.googleapis.com` under `/youtube/v3/`, for example `GET /youtube/v3/subscriptions` or `GET /youtube/v3/playlists` with `query:{part:"snippet",mine:"true"}`).

**Workspace admin (optional, admin accounts only)** is an optional service for administering the organisation's Google Workspace through the Admin SDK: users, groups and their members, organisational units, devices, domains, admin roles, custom user fields, calendar resources and Chrome printers (the Directory API), audit logs and usage reports (Reports), and moving a leaving user's Drive and Calendar data to someone else (Data Transfer). Most connections do not need it. Never suggest it unless the user explicitly asks to manage the organisation's users, groups or devices, and never add it to a connection on your own initiative. Before they select it, say two things plainly: it lets Arc change things for the whole organisation, such as creating or deleting users, resetting passwords and changing group membership; and Google answers it only when the connected account has a Google Workspace admin role, so an ordinary account gets a refusal from Google even after consent. Group settings (who can join, post to and view a group), licences, Cloud Identity, Alert Center and Vault are outside it, because the installed `gws` cannot call those APIs; `gws-admin` describes the separate sign-in an operator can approve for them.

On the Internal route, if the user is not an administrator, explain that an administrator must complete the Google Cloud steps. Once the administrator is available, generate this instance's requirements and give the user a concise handoff checklist; the downloaded client JSON must still return through this chat's secure form, never ordinary chat.

If they want several Arc instances, explain that this flow configures only the current instance and must be repeated from each instance so each one supplies its own exact callback and stores its own credentials. Recommend one shared organisation-owned Google Cloud project and Internal consent configuration, with a separate Web OAuth client named for each Arc instance. Do not collect or guess another instance's callback from this chat.

### Two routes: Personal mode or Internal

Settle the route at the start and keep to it. If Google or Arc refuses a step, give the exact error and stop, rather than switching route or adding Google Cloud steps this skill does not give.

- **Personal mode** is the route for anyone connecting their own Google account, personal Gmail included. Only the Google account that creates the app can authorise it, so the person whose account it is does the Google page signed in as that account; nobody can make it for them. Google needs no verification for it, shows no unverified-app screen, and the access does not expire after a week. In a Google Workspace organisation, an admin may still have to allow Gmail and Drive access for it.
- **Internal** is for an organisation's administrator setting up one app that several staff connect through, with the walkthrough under *Guide one Google page at a time*.

To them it is their Gmail or their Google account, never "Google Workspace", which is only this connection's name.

**The offer comes first and alone.** Once the route is Personal mode, and before any other question, link or step, show this card with `ui_show` and end the turn there. Steps in the same message hide the offer, so they wait for the second button. Skip the card only if they have already said which they want.

```json
{"title":"Connect your Gmail","summary":"This takes a few settings on Google's own pages. I can do them with you in your browser, through a small extension called Sidekick: you choose what I can see and do there. You sign in, accept Google's terms and download one file. It works with a free Gmail account, with no admin and no cost.","components":[
 {"id":"root","component":"Column","children":["buttons"]},
 {"id":"buttons","component":"Row","children":["together","myself"]},
 {"id":"together","component":"Button","variant":"primary","label":"Do it with me (recommended)","action":{"event":{"name":"set_up_together"}}},
 {"id":"myself","component":"Button","label":"I'll do it myself","action":{"event":{"name":"set_up_myself"}}}
],"finalActions":["set_up_together","set_up_myself"]}
```

Put its words in their language, say "Google account" where they want more than Gmail, and don't explain Sidekick if it is already connected. In a chat app without buttons, ask the same as one short question, still without the steps.

Once they have chosen, ask what is still missing from *Ask before setup*, if anything, and name the access Arc asks Google for, from the scopes `requirements` returned (Gmail read and write is `gmail.modify`: read, organise and send).

**Together.** With Sidekick in their browser, or on a PC or Mac where you can act on the screen, start right away, without suggesting the extension as well. With neither, that button is the yes `sidekick-setup` waits for: set up the browser extension with them, leave out its warning, don't ask again, and then carry on here. If its access is Observe only, as a new connection's is, ask them to choose Change things.

They act at two points: signing in to Google, and from ticking Google's terms through **Continue** to **Download JSON**, so the client is made only while they are at the computer. You open the page, choose **Web application**, add the callback, tick the AI-powered agent box, then hand over. The **OAuth client created** dialogue shows the client secret in plain text, so never look at it in any way: no snapshot, no `find`, no screenshot, and no other action on the page while it is open. They click **Download JSON** there themselves. Once they say the file is downloaded and the dialogue closed, enable the APIs for them. On these heavy pages a screenshot sees more reliably than a snapshot `read`.

**By themselves.** Tell them what it takes: five steps in Google Cloud, four on one page and then one click per service; then adding the file Google gives them to this chat's secure form. Then give them the steps.

The steps, whoever does them:

1. Open [Personal mode setup](https://console.cloud.google.com/auth/overview/personal) signed in as the account being connected. Keep the new project it offers, or choose an earlier Personal mode project.
2. Under **Application type**, choose **Web application**. Under **Authorized redirect URIs**, click **Add URI** and paste the callback `requirements` returned.
3. Tick **Use this client for an AI-powered agent**, since Arc is one; it grants nothing extra, and Arc works without it. Accept the terms of service and click **Continue**.
4. In **OAuth client created**, click **Download JSON**. Google shows the secret only in this dialogue.
5. Enable each API `requirements` returned, from the table below, with the Personal mode project in Google's project selector.

The secure form and Google sign-in then follow as for Internal. Google's `client_user_mismatch` means someone other than the app's creator is signing in. Load `email-connect` only once the inbox is being set up, after Google is connected.

### Ownership and useful Google names

On the Internal route, explain the boundary before sending the administrator into Google Cloud. The setup unit is one Arc tenant instance: one Google Workspace or Cloud administrator creates the Internal app for that instance. Individual employees do not each create an app, although each Google account that is connected must complete Google's own sign-in and consent. The callback returned by `connections requirements` is derived from this instance's public URL and must appear exactly in the Web client's authorised redirect URIs.

Offer names that make the owner and instance obvious, using the organisation name plus a stable instance, environment or hostname label:

- Google Cloud project display name: `Arc - <organisation> - <instance>`, for example `Arc - Example Co - Production`.
- OAuth app name: `Arc for <organisation> - <instance>`, for example `Arc for Example Co - Production`.
- Web OAuth client name: `Arc web - <instance hostname>`, for example `Arc web - player-one.example.test`.

For a single Arc instance, recommend one organisation-owned project, Internal app and Web client for the simplest ownership and isolation. For the multi-instance case, follow the shared-project and separate-client recommendation above. A single client can list several exact redirect URIs and hold a secret for each instance, which is how an administrator reuses a client they made before; a separate client per instance stays the preferred default. A central company callback router is a separate custom architecture and is not part of this guided flow; the current callback terminates at the originating Arc instance, where its OAuth state is stored.

### Selected services and Google API links

Google requires each selected Workspace API to be enabled separately in the same Cloud project that owns the OAuth client. Give the customer only the links for services they selected, one at a time:

| Service | What Arc can use it for | Direct Google Cloud enable link |
|---------|--------------------------|---------------------------------|
| Calendar | Events, availability and scheduling | [Enable Google Calendar API](https://console.cloud.google.com/apis/enableflow;apiid=calendar-json.googleapis.com) |
| Gmail | Reading, searching, organising and sending mail | [Enable Gmail API](https://console.cloud.google.com/apis/enableflow;apiid=gmail.googleapis.com) |
| Drive | Finding, reading, uploading and sharing files and folders | [Enable Google Drive API](https://console.cloud.google.com/apis/enableflow;apiid=drive.googleapis.com) |
| Tasks | Task lists and tasks | [Enable Google Tasks API](https://console.cloud.google.com/apis/enableflow;apiid=tasks.googleapis.com) |
| Docs | Reading and editing a known Google document | [Enable Google Docs API](https://console.cloud.google.com/apis/enableflow;apiid=docs.googleapis.com) |
| Sheets | Reading and editing a known spreadsheet | [Enable Google Sheets API](https://console.cloud.google.com/apis/enableflow;apiid=sheets.googleapis.com) |
| Slides | Reading and editing a known presentation | [Enable Google Slides API](https://console.cloud.google.com/apis/enableflow;apiid=slides.googleapis.com) |
| YouTube (read-only) | Viewing channels, subscriptions and playlists | [Enable YouTube Data API v3](https://console.cloud.google.com/apis/enableflow;apiid=youtube.googleapis.com) |
| Workspace admin (optional) | Users, groups, members, org units and devices; audit and usage reports; data transfers | [Enable Admin SDK API](https://console.cloud.google.com/apis/enableflow;apiid=admin.googleapis.com) |

The general [Google Workspace API enablement guide](https://developers.google.com/workspace/guides/enable-apis) is the fallback when a direct link changes or does not open correctly.

### Guide one Google page at a time

Never say only "go to Google Cloud" or assume the user knows where a setting lives. Treat setup as an interactive walkthrough. At each stage, give the direct link, name the page heading and control they should see, give only the next few actions, then ask them to reply when done before moving on. Remind them to check the project selector in Google's top bar after opening every link because Google may reopen the last project they used.

On the Internal route, use these stages and links:

1. [Manage resources](https://console.cloud.google.com/cloud-resource-manager): under the page heading **Manage resources**, select the customer's organisation at the top. Select an existing project or click **Create Project**. For a new project, enter the suggested display name, make sure **Location** is the customer's organisation or intended folder, then click **Create**. Do not use **No organisation** for an Internal app. If the name is too long, shorten the organisation or instance label rather than adding personal information.
2. For each API returned by `connections requirements`, give its direct enable link from the table above. Ask the administrator to open one link, confirm the intended project in Google's top project selector, confirm the page names the expected API, then click **Enable**. When it shows **Manage** or reports that the API is enabled, move to the next selected service. If the direct link opens the generic [API Library](https://console.cloud.google.com/apis/library), search for the exact API name returned by Arc. Do not enable APIs that were not returned.
3. [Google Auth Platform - Branding](https://console.cloud.google.com/auth/branding): if the page says **Google Auth platform not configured yet**, click **Get Started**. Under **App Information**, enter the suggested app name and choose the organisation's support email. Complete the contact email when Google asks for it.
4. [Google Auth Platform - Audience](https://console.cloud.google.com/auth/audience): under **User type**, choose **Internal**. If **Internal** is unavailable, stop and explain that the project is not attached to the Workspace organisation or the signed-in account lacks the required access. Arc's routes are Internal and Personal mode; External is neither.
5. [Google Auth Platform - Data Access](https://console.cloud.google.com/auth/scopes): an Internal app needs no scopes listed here, because Google lists scopes only for apps used outside the organisation, so the administrator can skip this page. If they choose to list scopes anyway, click **Add or Remove Scopes**, select only the exact scopes returned by `connections requirements`, then save, and keep that list complete when they later add services or Gmail settings.
6. [Google Auth Platform - Clients](https://console.cloud.google.com/auth/clients): click **Create Client**, choose **Web application**, enter the suggested client name, then find **Authorized redirect URIs** and click **Add URI**. Paste the exact callback URL returned by Arc into this section, not **Authorized JavaScript origins**. Click **Create**, then use **Download JSON** in the result or open the new client from the list and download its JSON there.

   **Reusing a Web client made before**, for example for another Arc instance: open the project that owns it (check Google's project selector), open the client from the Clients list, click **Add URI** under **Authorized redirect URIs**, paste the callback, and click **Save**. Google shows a client secret in full only when it is created, so the client's existing secrets are masked and its JSON cannot be downloaded again. Click **Add secret**, then download the JSON with the download button beside the new secret. Download it only after saving the callback: the JSON carries the client's redirect URIs, and Arc refuses a JSON that does not list this instance's callback. The older secrets stay enabled, so other instances using them keep working. If Google answers `redirect_uri_mismatch` right after the change, wait a few minutes and retry, since Google can take that long to apply a new redirect URI.
7. Return to this Arc chat and use the secure form. Never paste the downloaded JSON into an ordinary chat message.

If a label is missing or the user gets lost, ask for a cropped screenshot of the current Google page. Tell them to hide account details they do not want to share and never include the downloaded client JSON, client secret, OAuth code or token. Read the screenshot, identify the visible heading and controls, then give one precise next click; do not repeat the whole walkthrough.

1. Use only the services the user explicitly selected. Never send all services as a convenience default. Use the access level the user explicitly selected above. Call `connections` with `action:"requirements"`, `adapter:"google-workspace"`, and `options:{services,access,gmailSettings}` from the form.
2. Give the person doing the Google steps the returned callback URL, API list and scope list, then follow their route above. They must sign in and approve Google's own steps; Arc cannot silently create resources in somebody else's Google organisation.
3. Collect the downloaded JSON with a `form` card, never in chat. Show the catalogue manifest's setup step whose stage is `credentials` unchanged. The required secret field persists the JSON directly to Vault and the answer carries its native Vault reference (`__vault/<field id>`); the agent never receives the secret value.

Treat the returned native Vault ref as the canonical setup item identity. Sharing, rotation and the OAuth bundle upgrade change grants or versions, not the item ID. Before stopping, put the ref, selected services and access, and next action in the conversation TODO.

4. Stop immediately after `ui_show`. On the next turn, pass the exact returned native Vault reference to `connections` with `action:"start"` and the same `options:{services,access,gmailSettings}`. Do not rediscover it by metadata search. If access was changed, repair access to that same ref; search only when exact lookup confirms the item is missing. Never pass raw JSON, a client secret, a Google code or a token to `connections`.
5. Add the returned connection ID and next action to the same checkpoint, then give the user the Google authorisation URL. Do not store the authorisation URL, poll or ask them for the code. Google returns to `/oauth/google-workspace/callback`; the runtime exchanges the code, stores the durable refresh bundle in encrypted Vault, queues a `connection-status` system card into this originating chat and ensures the agent processes it. The callback tab shows only a small success or failure message. If Google's page says `invalid_client`, compare the client ID in the address they actually opened (ask for it: your own copy can look whole) with the one in the link `start` returned. Different or with asterisks means the link was damaged, not their set-up: give them the link again whole, and don't ask them to redo anything. Only if it is the same can the client itself be wrong or deleted.
6. When the `connected` system card arrives, retain its stable `connectionRef` for flows and future connection operations, then continue the original Workspace request without searching for the item again. The reference contains no credential material; Vault still owns the underlying account and exact grants. On a failure card, explain the safe error and restart setup. `missing_scopes` means a permission was left unticked on Google's consent screen: name it (Gmail, for a Gmail connection), ask them to tick it, and give the new link. Arc's routes show no unverified-app screen, so never tell anyone to click **Advanced** or **Go to … (unsafe)**; if that screen appears, the wrong project or client is in use, so stop and say so. Use `connections` `action:"status"` only for diagnosis. Use `action:"disconnect"` with the stable connection reference when the administrator asks to disconnect. Complete or clear the checkpoint when the original request finishes.

Once connected, call `save_memory` directly and record the human context future agents need: what the user plans to use this Workspace connection for, which Workspace services matter, and any lasting read-only or write preference or account label they supplied. Put reusable setup or operating lessons in the relevant Google Workspace skill notes instead. Do not save Vault refs, connection IDs, OAuth details or other technical setup state as memory.

### Adding services or access later

An existing connected OAuth bundle is also the reusable client for consent expansion. Ask the same service and access questions, call `requirements`, help the administrator enable the newly selected APIs in the original Google Cloud project, then call `start` with the same canonical Vault ref. Do not create another Cloud project, OAuth client or secure client-JSON capture. Google keeps the access the connection already has and adds the new request to it. The callback replaces the same Vault item only after Google returns a complete new grant; if the user declines part of it, the connection keeps its previous access.

`connections` `action:"status"` with the connection reference lists `capabilities`: one row per service and one each for `gmail-settings`, `admin-reports` and `admin-datatransfer`, each with the access the stored grant covers (`readwrite`, `readonly` or `none`). Read it before asking for more access, and ask only for what is missing.

To turn on Gmail settings for an existing connection, confirm the user wants it and that they understand filters can archive, delete or relabel incoming mail, then call `start` with the same connection reference and `options:{services:["gmail"],access:"readwrite",gmailSettings:true}`, and give them the Google authorisation link. The Gmail API is already enabled when Gmail is connected, so there is no Cloud step unless the administrator listed scopes on the Data Access page.

To add Workspace admin to an existing connection, only when the user asks for it, confirm the two points in the Workspace admin paragraph above, then call `requirements` and `start` with the same connection reference and `options:{services:["admin"],access}`. The administrator enables the Admin SDK API in the original Cloud project. A connection that added Workspace admin before reports and data transfers were part of it approves them the same way, with the same `services` and `access`.

To add YouTube (read-only) to an existing connection, call `requirements` and `start` with the same connection reference and `options:{services:["youtube"],access:"readonly"}`. The administrator enables the YouTube Data API v3 in the original Cloud project and completes Google's consent screen; Google keeps the services the connection already has.

### Verify selected services after connection

A successful `connected` card and Vault binding prove the account is authorised; they do not prove that every selected API is enabled in Google Cloud. Before reporting setup complete, verify each selected service separately with the smallest safe read unless the user declines. Calendar can list a small event page, Gmail can read the mailbox profile, Drive can list one file's metadata, Tasks can list one task list, YouTube can call `connections` `action:"request"` with `capability:"youtube"`, `access:"readonly"`, `method:"GET"`, `path:"/youtube/v3/channels"`, `query:{part:"id",mine:"true"}`, and Workspace admin can list one user with `gws admin-reports:directory_v1 users list --params '{"customer":"my_customer","maxResults":1}'`. The installed `gws` has no `admin` service: Workspace admin commands are always spelled `gws admin-reports:directory_v1 <resource> <method>`, as `gws-admin` describes.

Docs, Sheets and Slides need a concrete resource before their APIs can be read. Ask the user for a document, spreadsheet or presentation link, or its ID, then use a read-only metadata request. If they want Arc to locate the resource by name or folder instead, Drive must also be selected and enabled. Do not create a test file without explicit approval.

If Google returns `SERVICE_DISABLED`, `accessNotConfigured`, or says the API has not been used in the project or is disabled, the OAuth connection and Vault binding may already be healthy. Google can take a few minutes to apply an API turned on just before, so on a first read right after connecting, wait about a minute and retry the same read once before asking them anything. A read that works on that retry was Google catching up, not a missed step, so there is nothing to save about it. If it still fails, give the customer that service's direct enable link above, remind them to select the Cloud project that owns this OAuth client, guide them through **Enable**, then retry the same safe read once. Do not restart OAuth, replace the Vault item or request another binding for an API-disabled error. If it remains disabled, ask for a cropped screenshot of the API page and check the selected project.

An insufficient-scope error is different. Run `requirements` for the additional services or access, then start consent expansion with the same connected Vault ref as described above. Creating or changing Gmail filters or the vacation reply needs the Gmail settings option above, and a refusal or insufficient-scope error for them is never fixed by repeating the same choices. Forwarding, delegates and send-as aliases need a permission Arc does not request, so expansion cannot fix an error for those either: tell the user that Arc cannot change them. A Workspace admin call that Google refuses with "Not Authorized to access this resource/api" after the scopes were granted means the connected account lacks the admin role for it; consent expansion cannot fix that. Tell the user that a Google Workspace super administrator must grant that account an admin role, or the connection must use an admin account.

## Prerequisites

1. `gws` installed on demand and the intended Google Workspace account connected through Arc.
2. `skills_load skill="gws-shared"` before any other GWS skill (covers install, auth, global flags, output formatting).

## Service Skills

Match the user's request to one of these skills and load it:

| Request involves | Load (by name) | Covers |
|-----------------|----------------|--------|
| Gmail read / search / labels / filters / attachments | `gws-gmail` | Gmail API through the explicitly connected account |
| Send through the explicitly connected Gmail account | `gws-gmail-send` | Gmail user OAuth; confirm recipients and content first |
| Generic email or operator notification | `email-connect` or `communication` | Platform-native delivery rather than a Workspace action |
| Email triage / inbox management | `gws-gmail-triage` | Bulk label, archive, filter |
| Calendar (events, scheduling) | `gws-calendar` | Full Calendar API |
| Checking agenda / free-busy | `gws-calendar-agenda` | Agenda views, availability |
| Creating calendar events | `gws-calendar-insert` | Event creation |
| Files, folders, sharing | `gws-drive` | Full Drive API |
| Uploading files | `gws-drive-upload` | File upload |
| Google Docs (create, read, edit) | `gws-docs` | Full Docs API |
| Writing or editing a document | `gws-docs-write` | Document editing |
| Google Sheets (create, read, edit) | `gws-sheets` | Full Sheets API |
| Reading spreadsheet data | `gws-sheets-read` | Sheet reading |
| Appending rows to a sheet | `gws-sheets-append` | Row append |
| Google Chat (spaces, messages) | `gws-chat` | Full Chat API |
| Sending a chat message | `gws-chat-send` | Message sending |
| Google Meet (meetings, recordings) | `gws-meet` | Full Meet API |
| Google Tasks (task lists, tasks) | `gws-tasks` | Full Tasks API |
| Gmail push notifications / watch | `gws-gmail-watch` | Pub/Sub watch |
| Admin (users, groups, orgunits) | `gws-admin` | Directory API |
| Admin reports / audit logs | `gws-admin-reports` | Reports API |
| Alert Center (security alerts) | `gws-alertcenter` | Alert Center API |
| Apps Script (projects, deployments) | `gws-apps-script` | Apps Script API |
| Apps Script push deploy | `gws-apps-script-push` | Push and deploy |
| Classroom (courses, students) | `gws-classroom` | Classroom API |
| Cloud Identity (groups, memberships) | `gws-cloudidentity` | Cloud Identity API |
| Events (subscriptions, notifications) | `gws-events` | Google Events API |
| Events renew subscription | `gws-events-renew` | Subscription renewal |
| Events subscribe | `gws-events-subscribe` | Create subscription |
| Google Forms (create, manage) | `gws-forms` | Forms API |
| Groups settings | `gws-groupssettings` | Groups Settings API |
| Google Keep (notes, lists) | `gws-keep` | Keep API |
| Licensing (assign, manage) | `gws-licensing` | Licensing API |
| Model Armor (AI safety) | `gws-modelarmor` | Model Armor API |
| Model Armor create template | `gws-modelarmor-create-template` | Template creation |
| Model Armor sanitise prompt | `gws-modelarmor-sanitize-prompt` | Prompt sanitisation |
| Model Armor sanitise response | `gws-modelarmor-sanitize-response` | Response sanitisation |
| People / Contacts | `gws-people` | People API |
| Reseller (subscriptions, customers) | `gws-reseller` | Reseller API |
| Google Slides (presentations) | `gws-slides` | Slides API |
| Google Vault (holds, exports) | `gws-vault` | Vault API |
| YouTube (read-only channels, subscriptions, playlists) | none (`connections` `request` or `use` with `capability:"youtube"`, `access:"readonly"`) | YouTube Data API v3 (`/youtube/v3/`); `gws` does not support YouTube |

## Multiple services

If the request spans multiple services (e.g. "email the spreadsheet data"), read each relevant skill. Start with the data source, then the action target.
