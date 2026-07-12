---
name: ui-backups
description: "The Backups page (/backups), an Export / Import workbench: move agents, the shared skill library, system notes, flows & jobs, workspaces, and Projects data in and out of the instance as zip archives, with merge-by-default import and an audit log. Informational: there is no agent tool for it; the assistant explains what travels and how import behaves, while the operator drives it."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F4E6"
disable-model-invocation: true
---

# Backups -- Export / Import (/backups)

Where the operator moves their setup in and out of the instance as zip archives -- to keep a backup, or to copy agents, skills, and flows from one instance to another. It is tabbed: each tab exports one kind of thing, plus an Import tab and an Audit log. Talk to the operator about "exporting and importing your agents, skills and flows", not snapshots or manifests.

## What each tab does

- **Agents** -- pick the agents to export and which parts travel: the agent's configuration (always), its own skills, its workspace files, and its secrets (off by default). An agent comes out self-contained.
- **Skills** -- two separate things: the shared skill library (the skills shared across every agent), and system notes (the operator's own refinements to the built-in skills).
- **Flows & Jobs** -- flows, jobs, and flow providers.
- **Workspaces** -- workspace records and, when selected, their files.
- **Projects** -- every project, entity membership, and chat assignment stored in `easy.db`. Restore changes only the Projects-owned tables, not unrelated Easy data.
- **Import** -- bring an archive back in.
- **Audit log** -- a record of every export and import; a "Details" link opens the full entry.

## The parts operators get wrong (explain these)

- **There are three kinds of skill, and only two travel.** The shared library (one set, used by every agent) exports on the Skills tab. An agent's own skills travel only inside that agent's export, via its "Agent skills" part. The built-in system skills are never exported -- only the operator's notes on them travel, and on import a note attaches only if that skill already exists on the target; it never recreates the skill.
- **Import keeps existing items by default.** Every clash defaults to keeping what is already there; new items are added; overwriting an existing item is a deliberate, per-item choice; anything whose dependencies are missing is skipped. A Projects overwrite transactionally restores the backed-up Projects tables as one unit. Before a single thing is written the operator sees a pre-flight.
- **Secrets only leave if asked.** They travel only when the operator ticks the Secrets part on an agent export; otherwise they are stripped.
- **Downloads are private, time-limited links.** A large export may come down as several parts bundled into one zip -- the operator extracts it before importing it back.

## Coverage

Informational: there is no tool to export or import for the operator, and the work is inherently in the browser anyway -- choosing what to include, downloading the archive, uploading one back, and reviewing the pre-flight. Your job is to explain what each tab does, what travels (especially the skill buckets), and the merge-never-destroy import, so the operator drives it confidently, then point them at the tab they need.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Agents](/agents)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Agents -- `/agents`
- Skills -- `/skills`
- Workspaces -- `/workspaces`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.
