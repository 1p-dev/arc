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

## Before routing here

**1. Is this actually a Google Workspace job?**
"Send me an email", "notify me" or "remind me" normally means the platform's own email or notification path. Use `email-connect`, `communication` or `operator_message`. Continue here when the operator explicitly wants to act through a Google Workspace account they have connected, including Gmail, Drive, Docs, Sheets, Calendar or Admin.

**2. Is `gws` available and Workspace connected?** Run only the installation preflight here:

```bash
command -v gws || npm install -g @googleworkspace/cli
gws --version
```

- Installing `gws` on demand is correct because the tools area persists. Do not install `gcloud` or run interactive Google authentication on the instance.
- Check connection through vault metadata as described in `gws-shared`, not with `gws auth status`. If there is no connected Google Workspace item, stop and direct the operator to connect it through Easy.
- Every API call uses the approved Easy vault proxy binding described in `gws-shared`. Never pass a credential file or token to `gws`.

## Prerequisites

1. `gws` installed on demand and the intended Google Workspace account connected through Easy.
2. `skills_load skill="gws-shared"` before any other GWS skill (covers install, auth, global flags, output formatting).

## Service Skills

Match the user's request to one of these skills and load it:

| Request involves | Load (by name) | Covers |
|-----------------|----------------|--------|
| Gmail read / search / labels / filters | `gws-gmail` | Gmail API through the explicitly connected account |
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

## Multiple services

If the request spans multiple services (e.g. "email the spreadsheet data"), read each relevant skill. Start with the data source, then the action target.
