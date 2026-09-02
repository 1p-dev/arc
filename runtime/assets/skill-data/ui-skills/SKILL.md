---
name: ui-skills
description: "The Skills page (Admin → Memory → Skills, /admin/skills): the catalogue of skills the operator's agents can use -- browse, search, preview, and install. The skill-router skill is the entry point for any skill task (writing, importing, configuring, loading); the skill-marketplace skill installs new ones."
parent: ui-admin
metadata:
  openclaw:
    emoji: "\U0001F4DA"
disable-model-invocation: true
---

# Admin → Skills (/admin/skills)

Reached from **Memory** in the Admin menu. The catalogue of shared and bundled skills -- the bits of know-how agents across the instance can use. The page lets the operator browse by category, search and preview a skill. Project-owned skills live under Project → Manage → Skills, where they can override same-named shared skills for that project. Talk to the operator about "what your agents know how to do", not skill tiers.

## Acting on this page

- **Find and explain.** The `skills_search` tool finds skills by what they do; use it to answer "is there a skill for X" or "what does this one do". The operator can see the list, so lead with the answer, not a re-list.
- **Say where one came from.** The right of each row says where the skill lives: **Built-in** ships with Easy, **Added here** was added to this installation, and **One agent's own** belongs to a single agent's workspace. Use those words back to the operator; the underlying source names (bundled, managed, workspace) mean nothing to them.
- **Preview.** Opening a skill on the page shows a read-only preview of its files -- the skill definition first, then any companion files -- for reading what a skill actually says. Changing a skill goes through the `skill-router` skill.
- **Skill tasks.** Writing a new skill, importing one, configuring or refining one -- the `skill-router` skill routes all of these to the right procedure; lean on it rather than improvising.
- **Install new ones.** The `skill-marketplace` skill covers finding and installing skills from the marketplace.

## Deep material

- The `skill-router` skill -- the entry point for authoring, importing, configuring, or loading skills.
- The `skill-marketplace` skill -- browsing and installing marketplace skills.

Coverage is partial: searching, explaining, and routing skill work are supported; there is no enable control on the page; skills are added, changed and removed through the assistant or a project's Skills tab.
