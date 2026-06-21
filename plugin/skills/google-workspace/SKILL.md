---
name: google-workspace
description: "Google Workspace operations: Gmail, Calendar, Drive, Docs, Sheets, Chat, Meet, Tasks. Read this skill first for any Google Workspace request, then follow the pointer to the specific service skill."
metadata:
  {"openclaw": {"emoji": "🏢", "always": true}}
disable-model-invocation: true
---

# Google Workspace Skills

This is a router skill. When the user's request involves Google Workspace, find the right service skill below and load it with `skills_load skill="<gws-name>"`. Always `skills_load skill="gws-shared"` first for authentication, global flags, and security rules.

> **IMPORTANT:** Use `skills_load` (by name) for every GWS child below. Do NOT pass the `~/.openclaw/skill-data/...` path to the file-reading tool -- the GWS skills live in hidden `skill-data/` and have accumulated `NOTES.md` lessons that only `skills_load` attaches. Reading the path directly returns a stale, partial skill.

## ⛔ Before you route here — two checks, every time

**1. Is this actually a Google Workspace job?**
"Send me an email", "email me X", "notify me", "remind me" means the operator wants to *receive* a message — that is the platform's **own email**, NOT this skill. Use **`email-connect`** (connect their inbox, then send through it) or the **`communication`** skill / `operator_message` for notifications. Only continue here when the operator wants to act *on a Google Workspace account they have already connected* — read their Gmail, edit a Doc/Sheet, manage Drive/Calendar/Admin.

**2. Is `gws` set up?** Run the preflight:

```bash
command -v gws || npm i -g @googleworkspace/cli   # not pre-installed; installing it now PERSISTS
gws auth status                                    # auth_method != "none" ⇒ authenticated
```

- **Installing `gws` on demand is fine** — the tools area is on the PVC, so it survives restarts. What you must **NOT** do: run interactive `gws auth login` / `gws auth setup` / `gcloud auth login` on the instance, install the gcloud SDK, or ask the operator to paste verification codes / set GCP projects / make OAuth clients. That browser-OAuth dance cannot complete on a headless pod and has burned 170+ turns.
- If `auth_status` is `"none"`, the Google account isn't connected yet. Connecting is a one-time, mostly **off-pod** step — a service-account key for Drive/Sheets/Docs/Calendar (on resources shared with it), or an off-pod user-OAuth token for Gmail **read**. See `gws-shared` → Authentication.
- For **sending email**, don't connect gws at all — gws cannot send Gmail as a user. Use the native email path from check 1.

## Prerequisites

1. `gws` installed (install on demand — it persists) and **authenticated** for the use case (check 2). Gmail **send** is not a gws job — route it to `email-connect`.
2. `skills_load skill="gws-shared"` before any other GWS skill (covers install, auth, global flags, output formatting).

## Service Skills

Match the user's request to one of these skills and load it:

| Request involves | Load (by name) | Covers |
|-----------------|----------------|--------|
| Gmail **read** / search / labels / filters | `gws-gmail` | Gmail API (read side; **send is not a gws job** — see below) |
| **Sending** an email | `email-connect` (native SMTP) | gws cannot send Gmail as a user; use the connected inbox |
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

## Multiple services

If the request spans multiple services (e.g. "email the spreadsheet data"), read each relevant skill. Start with the data source, then the action target.
