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

## Prerequisites

1. The `gws` CLI must be installed and on `$PATH`.
2. `skills_load skill="gws-shared"` before any other GWS skill (covers auth, global flags, output formatting).

## Authentication -- remote users

The operator may not be on the same machine as the agent. Browser-based OAuth flows (`gws auth login`) will not work because the redirect goes to `localhost` on the server, not the operator's browser. Prefer service account authentication (`GOOGLE_APPLICATION_CREDENTIALS`) or pre-existing credentials. If interactive OAuth is unavoidable, use `gws auth login --no-launch-browser` and send the authorisation URL to the operator (via `teammate_message`) so they can complete it in their own browser and paste back the code.

## Service Skills

Match the user's request to one of these skills and load it with `skills_load skill="<name>"` (the leaf name is the last path segment, e.g. `gws-gmail-send`). Paths are shown only as a debug reference -- never pass them to the file-reading tool.

| Request involves | Skill path | Covers |
|-----------------|-----------|--------|
| Email (send, read, search, labels, filters) | `~/.openclaw/skill-data/gws-gmail/SKILL.md` | Full Gmail API |
| Sending a specific email | `~/.openclaw/skill-data/gws-gmail-send/SKILL.md` | Composing and sending |
| Email triage / inbox management | `~/.openclaw/skill-data/gws-gmail-triage/SKILL.md` | Bulk label, archive, filter |
| Calendar (events, scheduling) | `~/.openclaw/skill-data/gws-calendar/SKILL.md` | Full Calendar API |
| Checking agenda / free-busy | `~/.openclaw/skill-data/gws-calendar-agenda/SKILL.md` | Agenda views, availability |
| Creating calendar events | `~/.openclaw/skill-data/gws-calendar-insert/SKILL.md` | Event creation |
| Files, folders, sharing | `~/.openclaw/skill-data/gws-drive/SKILL.md` | Full Drive API |
| Uploading files | `~/.openclaw/skill-data/gws-drive-upload/SKILL.md` | File upload |
| Google Docs (create, read, edit) | `~/.openclaw/skill-data/gws-docs/SKILL.md` | Full Docs API |
| Writing or editing a document | `~/.openclaw/skill-data/gws-docs-write/SKILL.md` | Document editing |
| Google Sheets (create, read, edit) | `~/.openclaw/skill-data/gws-sheets/SKILL.md` | Full Sheets API |
| Reading spreadsheet data | `~/.openclaw/skill-data/gws-sheets-read/SKILL.md` | Sheet reading |
| Appending rows to a sheet | `~/.openclaw/skill-data/gws-sheets-append/SKILL.md` | Row append |
| Google Chat (spaces, messages) | `~/.openclaw/skill-data/gws-chat/SKILL.md` | Full Chat API |
| Sending a chat message | `~/.openclaw/skill-data/gws-chat-send/SKILL.md` | Message sending |
| Google Meet (meetings, recordings) | `~/.openclaw/skill-data/gws-meet/SKILL.md` | Full Meet API |
| Google Tasks (task lists, tasks) | `~/.openclaw/skill-data/gws-tasks/SKILL.md` | Full Tasks API |
| Gmail push notifications / watch | `~/.openclaw/skill-data/gws-gmail-watch/SKILL.md` | Pub/Sub watch |
| Admin (users, groups, orgunits) | `~/.openclaw/skill-data/gws-admin/SKILL.md` | Directory API |
| Admin reports / audit logs | `~/.openclaw/skill-data/gws-admin-reports/SKILL.md` | Reports API |
| Alert Center (security alerts) | `~/.openclaw/skill-data/gws-alertcenter/SKILL.md` | Alert Center API |
| Apps Script (projects, deployments) | `~/.openclaw/skill-data/gws-apps-script/SKILL.md` | Apps Script API |
| Apps Script push deploy | `~/.openclaw/skill-data/gws-apps-script-push/SKILL.md` | Push and deploy |
| Classroom (courses, students) | `~/.openclaw/skill-data/gws-classroom/SKILL.md` | Classroom API |
| Cloud Identity (groups, memberships) | `~/.openclaw/skill-data/gws-cloudidentity/SKILL.md` | Cloud Identity API |
| Events (subscriptions, notifications) | `~/.openclaw/skill-data/gws-events/SKILL.md` | Google Events API |
| Events renew subscription | `~/.openclaw/skill-data/gws-events-renew/SKILL.md` | Subscription renewal |
| Events subscribe | `~/.openclaw/skill-data/gws-events-subscribe/SKILL.md` | Create subscription |
| Google Forms (create, manage) | `~/.openclaw/skill-data/gws-forms/SKILL.md` | Forms API |
| Groups settings | `~/.openclaw/skill-data/gws-groupssettings/SKILL.md` | Groups Settings API |
| Google Keep (notes, lists) | `~/.openclaw/skill-data/gws-keep/SKILL.md` | Keep API |
| Licensing (assign, manage) | `~/.openclaw/skill-data/gws-licensing/SKILL.md` | Licensing API |
| Model Armor (AI safety) | `~/.openclaw/skill-data/gws-modelarmor/SKILL.md` | Model Armor API |
| Model Armor create template | `~/.openclaw/skill-data/gws-modelarmor-create-template/SKILL.md` | Template creation |
| Model Armor sanitise prompt | `~/.openclaw/skill-data/gws-modelarmor-sanitize-prompt/SKILL.md` | Prompt sanitisation |
| Model Armor sanitise response | `~/.openclaw/skill-data/gws-modelarmor-sanitize-response/SKILL.md` | Response sanitisation |
| People / Contacts | `~/.openclaw/skill-data/gws-people/SKILL.md` | People API |
| Reseller (subscriptions, customers) | `~/.openclaw/skill-data/gws-reseller/SKILL.md` | Reseller API |
| Google Slides (presentations) | `~/.openclaw/skill-data/gws-slides/SKILL.md` | Slides API |
| Google Vault (holds, exports) | `~/.openclaw/skill-data/gws-vault/SKILL.md` | Vault API |

## Multiple services

If the request spans multiple services (e.g. "email the spreadsheet data"), read each relevant skill. Start with the data source, then the action target.
