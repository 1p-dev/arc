---
name: ui-settings
description: "Router for the Settings area of the Easy web UI (/settings and its tabs). One hop: it says which ui-* leaf skill (or platform skill) holds the material for the tab the operator is on -- Models, Providers, Voice, Site, Search, Fold -- plus the few facts shared across the area. Load a leaf for real work on a tab; this is dispatch, not content."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "⚙️"
disable-model-invocation: true
---

# Settings (web UI) -- router

Settings is one page with tabs; each tab is its own route and its own assist
surface. The site-context marker reads `Settings › <Tab>`, so a marker is a
location on a specific tab, not "the settings page". Tabs are URL-driven
(`/settings/<tab>`). The **Advanced** toggle (Site tab) reveals the Search and
Fold diagnostic tabs; **Development** mode reveals Gateway (build-gated, off on
production).

Load the leaf for the tab in front of the operator -- one hop, not the family:

| Tab (route) | Load | For |
|---|---|---|
| Models (`/settings/models`) | `ui-models` | model routing: default chain, rules, simulate |
| Providers (`/settings/providers`) | `ui-providers` | connected AI services, signed-in accounts, healing stale models |
| Voice (`/settings/voice`) | `ui-voice` | voice defaults + health; real per-agent voice lives on the agent page |
| Site (`/settings`, `/settings/site`) | `ui-site` | instance name/logo/colour, cache flush, gateway restart, advanced toggles |
| Search (`/settings/search`) | -- (info) | local search-index diagnostics; just run `context_search` to actually search |
| Fold (`/settings/fold`) | -- (info) | Fold semantic-index diagnostics; a `context_search` source |
| Gateway (`/settings/gateway`) | -- (dev only) | connection plumbing; hidden on production |

A question asked from one tab about another (a models question from Providers)
just pulls that sibling leaf the same way.

Standing rule from `ui-assistant`: the operator can see the tab. Don't open by
reciting the cards, rows, or toggles on screen -- answer the question, act with
your tools, and only name things the tab is not currently showing.
