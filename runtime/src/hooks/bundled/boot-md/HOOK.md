---
name: boot-md
description: "Run BOOT.md on runtime startup"
homepage: https://docs.openclaw.ai/automation/hooks#boot-md
metadata:
  {
    "player-one":
      {
        "emoji": "🚀",
        "events": ["gateway:startup"],
        "requires": { "config": ["workspace.dir"] },
        "install": [{ "id": "bundled", "kind": "bundled", "label": "Bundled with Player One" }],
      },
  }
---

# Boot Checklist Hook

Runs `BOOT.md` at runtime startup for each configured agent scope, if the file exists in that agent's resolved workspace.
