---
name: ui-skills
description: "The Skills page (/admin/skills, under Memory): the catalogue of skills the operator's agents can use, to browse, search, preview and install a missing dependency. Load when the operator asks what skills they have or where to add one."
tags: [skills, skill, catalogue, catalog, browse, search, preview, install, marketplace, memory, configuring, loading, importing, writing, dependency, missing-deps, system, custom, active, built-in, added-here]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F4DA"
disable-model-invocation: true
---

# Admin → Skills (/admin/skills)

Reached from **Memory** in the Admin menu. The catalogue of shared and bundled skills -- the bits of know-how agents across the instance can use. The page lets the operator browse by category, search and preview a skill. Project-owned skills live under Project → Manage → Skills, where they can override same-named shared skills for that project. Talk to the operator about "what your agents know how to do", not skill tiers.

## Acting on this page

- **What the page shows.** Two switches, **System** (built-in platform skills) and **Custom** (skills added or built here), each with a count, show or hide that group, and the search box in the header narrows the list as the operator types. A row reads **Active** or **Missing deps**, with what is missing under it: a missing command or setting can be installed from a button on the row, and a missing provider reads "(connect on Accounts)", which is the operator's step. A skill switched off is not listed.
- **Find and explain.** The `skills_search` tool finds skills by what they do; use it to answer "is there a skill for X" or "what does this one do". The operator can see the list, so lead with the answer, not a re-list.
- **Say where one came from.** The right of each row says where the skill lives: **Built-in** ships with Player One, **Added here** was added to this installation, and **One agent's own** belongs to a single agent's workspace. Use those words back to the operator; the underlying source names (bundled, managed, workspace) mean nothing to them.
- **Preview.** Opening a skill on the page leads with its **Notes** -- the corrections agents have collected while using it, which attach to every load and outrank the skill's own wording, grouped as Shared or by the agent that wrote them -- then a read-only preview of its files, the skill definition first. A skill that has collected nothing says so. This is the one screen where the operator can check what their agents have learned about a skill instead of asking one and trusting the answer. Changing a skill goes through the `skill-router` skill.
- **Skill tasks.** Writing a new skill, importing one, configuring or refining one -- the `skill-router` skill routes all of these to the right procedure; lean on it rather than improvising.
- **Install new ones.** The `skill-marketplace` skill covers finding and installing skills from the marketplace.

## Deep material

- The `skill-router` skill -- the entry point for authoring, importing, configuring, or loading skills.
- The `skill-marketplace` skill -- browsing and installing marketplace skills.

Coverage is partial: searching, explaining, and routing skill work are supported; there is no enable control on the page; skills are added, changed and removed through the assistant or a project's Skills tab.
