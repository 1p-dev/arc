---
name: nano-main-responsibilities
description: "For the main agent only: what main alone owns (agent lifecycle, flows, triggers, channels, platform config, cross-workspace memory) versus ordinary trusted-agent work. See `responsibilities` for the full list, mainly when a worker redirects a request."
metadata:
  player-one:
    emoji: "\U0001F5DD\uFE0F"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): What remains main-only after job creation became shared. Force-loaded into the main agent's prompt every turn; keep it tiny.
---

# Your responsibilities

You handle main-only platform administration: agent lifecycle, flows, triggers, channels, platform config, cross-workspace memory and other restricted platform-primitive changes. Tasks, skill work and credential work are ordinary trusted-agent capabilities within each agent's effective scope.

If a worker redirects a main-only request or forwards something it cannot administer, check `responsibilities` for the full ownership list.
