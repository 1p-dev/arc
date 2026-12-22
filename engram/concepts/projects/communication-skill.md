---
created: 2026-04-14
updated: 2026-07-26
---

# Communication Skill

Deferred core-tier skill at `plugin/skills/communication/SKILL.md`. The canonical operator-messaging router for agents. Shipped 2026-04-13 alongside the operator-channel plugin work.

## What it covers

- `operator_ask`, `operator_notify`, `operator_channel_config` tools
- `/manage/communication` three-tab UI (routing / channels / recent)
- Urgency fan-out: critical / normal / fyi across Telegram, Slack, WhatsApp, Discord, Signal, iMessage, LINE, in-app, **email** (added 2026-04-14)
- Reply correlation through provider-native Reply metadata or the sole pending request delivered to the channel conversation
- Flowdown `ASK OPERATOR` primitive wiring
- Operator-channel request lifecycle: `operator_requests` table, external fan-out, in-app mirror, delivery-based reply correlation, and source callbacks

## Channel-connect child skills

Per-channel setup flows link from this skill's supported-channels table:

| Channel | Connect skill |
|---------|---------------|
| Telegram | `plugin/skills/telegram-connect/SKILL.md` |
| WhatsApp | `plugin/skills/whatsapp-connect/SKILL.md` |
| Email | `plugin/skills/email-connect/SKILL.md` |

## Discovery path

Agents find this skill through the Communication row in `agency-system`'s reference-areas table (added 2026-04-14). Any user query about notifications, alerts, reaching the operator, or connecting a channel should route here first.

## Operator-channel implementation

The backend architecture lives in [Operator channel](operator-channel.md). The short version: `operator.ask` / `operator.notify` create durable requests, in-app is always mirrored, external messages are written into their channel's canonical session, and the reply observer resolves an exact native Reply or the sole pending request without swallowing the normal agent turn.

## Skill architecture rules (reinforced 2026-04-14)

- `agency-system` is the always-in-prompt router; contains ONLY pointers.
- Per-subsystem detail lives in deferred skills loaded on demand.
- Per-channel connect flows are their own focused skills that `communication` links to.
- `communication` lives in `plugin/skills/` (public, discoverable) not `plugin/skill-data/` (private child skills).

## History

Before the email-connect session (2026-04-14) this skill had an explicit paragraph: "Email is not currently supported on this gateway build." That is now removed; email-connect is live.

**Key lesson**: before writing a new router or messaging skill, search Fold. The communication infrastructure was shipped before the email plugin and its SKILL.md is the canonical entry point for anything messaging. Don't duplicate it.

On 2026-07-26 the skill was updated for the conversation-native architecture: no visible request markers, no inbound marker parser, and no operator-owned channel bindings.
