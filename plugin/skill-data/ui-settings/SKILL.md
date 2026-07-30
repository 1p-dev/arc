---
name: ui-settings
description: "Router for the Settings area of the Easy web UI (/settings and its tabs). One hop to the ui-* leaf or platform skill for Models, Providers, Voice, Site or Search. Fold now lives under Manage > Advanced."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "⚙️"
disable-model-invocation: true
---

# Settings (web UI) -- router

Settings is one page with tabs; each tab is its own route and its own assist surface. The site-context marker reads `Settings > <Tab>`, so a marker is a location on a specific tab, not "the settings page". The **Advanced** toggle on the Site tab reveals Search; **Development** mode reveals Gateway and Development Testing, both hidden on production.

Match the tab in front of the operator to its skill -- one hop, not the family:

| Tab | Skill | For |
|---|---|---|
| Agent Models (`/settings/models`) | the `ui-models` skill | model routing for agents (chat, jobs, flows): default chain, effort defaults, rules, simulate -- the tab bar labels it "Agent Models" |
| Image Models (`/settings/images`) | the `ui-images` skill | the default image-generation model the image tool uses |
| Providers (`/settings/providers`) | the `ui-providers` skill | connected AI services, signed-in accounts, healing stale models |
| Voice (`/settings/voice`) | the `ui-voice` skill | voice defaults + health; real per-agent voice lives on the agent page |
| Site (`/settings`, `/settings/site`) | the `ui-site` skill | instance name/logo/colour, cache flush, gateway restart, advanced toggles |
| Search (`/settings/search`) | -- (info) | local search-index diagnostics; the `context_search` tool is how you actually search |
| Gateway (`/settings/gateway`) | -- (dev only) | connection plumbing; hidden on production |
| Development Testing (`/settings/development-testing`) | -- (dev only) | disk-health simulation for exercising the low-disk safeguard (the `ui-system` skill has the safeguard); hidden on production |

Vault is a standalone main-menu page at `/manage/vault`; use the `ui-vault` skill there.

Fold is a standalone Advanced page at `/manage/fold`; use the `ui-fold` skill there. `/settings/fold` is only a compatibility redirect to that page, not a Settings tab.

A question asked from one tab about another (a models question from Providers) just pulls that sibling skill the same way.

Standing rule from the `ui-assistant` skill: the operator can see the tab. Don't open by reciting the cards, rows, or toggles on screen -- answer the question, act with your tools, and name only what the tab is not currently showing.
