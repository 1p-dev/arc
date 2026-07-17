---
name: ui-settings
description: "Router for the Settings area of the Easy web UI (/settings and its tabs). One hop: it names which ui-* leaf skill or platform skill holds the material for the tab the operator is on -- Models, Providers, Vault, Voice, Site, Search, Fold. This is dispatch, not content."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "⚙️"
disable-model-invocation: true
---

# Settings (web UI) -- router

Settings is one page with tabs; each tab is its own route and its own assist surface. The site-context marker reads `Settings > <Tab>`, so a marker is a location on a specific tab, not "the settings page". The **Advanced** toggle (Site tab) reveals the Search and Fold diagnostic tabs; **Development** mode reveals Gateway and Development Testing (both off on production).

Match the tab in front of the operator to its skill -- one hop, not the family:

| Tab | Skill | For |
|---|---|---|
| Agent Models (`/settings/models`) | the `ui-models` skill | model routing for agents (chat, jobs, flows): default chain, rules, simulate -- the tab bar labels it "Agent Models" |
| Image Models (`/settings/images`) | the `ui-images` skill | the default image-generation model the image tool uses |
| Providers (`/settings/providers`) | the `ui-providers` skill | connected AI services, signed-in accounts, healing stale models |
| Vault (`/settings/vault`) | the `ui-vault` skill; it routes recovery to hidden `vault-migration` | encrypted credentials and secure notes, searchable metadata, access grants, migration, key status and redacted audit history |
| Voice (`/settings/voice`) | the `ui-voice` skill | voice defaults + health; real per-agent voice lives on the agent page |
| Site (`/settings`, `/settings/site`) | the `ui-site` skill | instance name/logo/colour, cache flush, gateway restart, advanced toggles |
| Search (`/settings/search`) | -- (info) | local search-index diagnostics; the `context_search` tool is how you actually search |
| Fold (`/settings/fold`) | -- (info) | Fold semantic-index diagnostics; a `context_search` source |
| Gateway (`/settings/gateway`) | -- (dev only) | connection plumbing; hidden on production |
| Development Testing (`/settings/development-testing`) | -- (dev only) | disk-health simulation for exercising the low-disk safeguard (the `ui-system` skill has the safeguard); hidden on production |

A question asked from one tab about another (a models question from Providers) just pulls that sibling skill the same way.

Standing rule from the `ui-assistant` skill: the operator can see the tab. Don't open by reciting the cards, rows, or toggles on screen -- answer the question, act with your tools, and name only what the tab is not currently showing.
