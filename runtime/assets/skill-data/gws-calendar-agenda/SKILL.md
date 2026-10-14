---
name: gws-calendar-agenda
version: 1.0.3
description: "Google Calendar: Show upcoming events across all calendars."
metadata:
  player-one:
    emoji: "📅"
    category: "productivity"
    requires:
      bins: ["gws"]
    cliHelp: "gws calendar +agenda --help"
tier: deferred
---

# calendar +agenda

> **PREREQUISITE:** Read `../gws-shared/SKILL.md` for auth, global flags, and security rules. If missing, run `gws generate-skills` to create it.

Show upcoming events across all calendars

## Usage

```bash
gws calendar +agenda
```

## Flags

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--today` | — | — | Show today's events |
| `--tomorrow` | — | — | Show tomorrow's events |
| `--week` | — | — | Show this week's events |
| `--days` | — | — | Number of days ahead to show |
| `--calendar` | — | — | Filter to specific calendar name or ID |

## Examples

```bash
gws calendar +agenda
gws calendar +agenda --today
gws calendar +agenda --week --format table
gws calendar +agenda --days 3 --calendar 'Work'
```

## Tips

- Read-only — never modifies events.
- Queries all calendars by default; use --calendar to filter.

## Player One Vault proxy paths

For `+agenda`, approve `GET` access to `/calendar/v3/users/me/calendarList` and `/calendar/v3/calendars/`. It also requests `/calendar/v3/users/me/settings/timezone` unless a valid IANA timezone is supplied with `--timezone`. If the user's timezone is known, pass `--timezone` and omit the settings path from the approval. Player One keeps `account_timezone` in the platform-managed state for the selected connection; the agent must not select or reuse that state itself.

## See Also

- [gws-shared](../gws-shared/SKILL.md) — Global flags and auth
- [gws-calendar](../gws-calendar/SKILL.md) — All manage calendars and events commands
