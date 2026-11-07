---
name: eightctl
description: "Control Eight Sleep pods with the eightctl CLI: status, temperature, alarms, and schedules. Activate when the user says: set my Eight Sleep temperature, check Eight Sleep status, set a sleep alarm, warm the bed."
tier: deferred
tags: [eight-sleep, sleep, temperature, smart-home, bed, alarm]
homepage: https://eightctl.sh
metadata:
  {
    "player-one":
      {
        "emoji": "🛌",
        "summary": "Control an Eight Sleep pod with the eightctl CLI: status, temperature, alarms, schedules, audio. Applies only when the user asks to check or change their Eight Sleep bed, warm it or set a sleep alarm. Needs the eightctl binary and the user's Eight Sleep login.",
        "requires": { "bins": ["eightctl"] },
        "install":
          [
            {
              "id": "go",
              "kind": "go",
              "module": "github.com/steipete/eightctl/cmd/eightctl@latest",
              "bins": ["eightctl"],
              "label": "Install eightctl (go)",
            },
          ],
      },
  }
---

# eightctl

Use `eightctl` for Eight Sleep pod control. Requires auth.

Auth

- Config: `~/.config/eightctl/config.yaml`
- Env: `EIGHTCTL_EMAIL`, `EIGHTCTL_PASSWORD`

Quick start

- `eightctl status`
- `eightctl on|off`
- `eightctl temp 20`

Common tasks

- Alarms: `eightctl alarm list|create|dismiss`
- Schedules: `eightctl schedule list|create|update`
- Audio: `eightctl audio state|play|pause`
- Base: `eightctl base info|angle`

Notes

- API is unofficial and rate-limited; avoid repeated logins.
- Confirm before changing temperature or alarms.
