---
name: google-workspace
description: "Google Workspace operations: Gmail, Calendar, Drive, Docs, Sheets, Chat, Meet, Tasks. Read this skill first for any Google Workspace request, then follow the pointer to the specific service skill."
metadata:
  {"openclaw": {"emoji": "🏢", "always": true}}
---

# Google Workspace Skills

This is a router skill. When the user's request involves Google Workspace, find the right service skill below and read it. Always read `gws-shared` first for authentication, global flags, and security rules.

## Prerequisites

1. The `gws` CLI must be installed and on `$PATH`.
2. Read the `gws-shared` skill before any other GWS skill (covers auth, global flags, output formatting).

## Authentication -- remote users

The operator may not be on the same machine as the agent. Browser-based OAuth flows (`gws auth login`) will not work because the redirect goes to `localhost` on the server, not the operator's browser. Prefer service account authentication (`GOOGLE_APPLICATION_CREDENTIALS`) or pre-existing credentials. If interactive OAuth is unavoidable, use `gws auth login --no-launch-browser` and send the authorisation URL to the operator (via `teammate_message`) so they can complete it in their own browser and paste back the code.

## Service Skills

Match the user's request to one of these skills and read it:

| Request involves | Read skill | Covers |
|-----------------|------------|--------|
| Email (send, read, search, labels, filters) | `gws-gmail` | Full Gmail API |
| Sending a specific email | `gws-gmail-send` | Composing and sending |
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
